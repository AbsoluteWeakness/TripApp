import { Injectable, Logger } from '@nestjs/common';
import { Category, Pace, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlacesService } from '../places/places.service';
import { WeatherService } from './weather.service';
import { CATEGORY_COST_HEURISTIC } from '../places/kinds-map';
import { distributeItemsAcrossDays, selectBalancedDayItems } from './distribute-days';

const DAY_START_MINUTES = 9 * 60; // 09:00
const WALKING_SPEED_KMH = 4.5;
const CITY_ROUTE_DETOUR_FACTOR = 1.25;
const CENTRAL_START_RADIUS_KM = 4;

const ACTIVITIES_PER_DAY: Record<Pace, number> = {
  RELAXED: 4,
  MEDIUM: 6,
  INTENSE: 8,
};

const DEFAULT_CATEGORIES: Category[] = [
  'HISTORY',
  'ARCHITECTURE',
  'CULTURE',
  'NATURE',
  'FOOD',
  'ENTERTAINMENT',
];

const MAX_POOL_PER_CATEGORY = 80;

const CATEGORY_WEIGHT: Record<Category, number> = {
  HISTORY: 1,
  ARCHITECTURE: 1,
  CULTURE: 1,
  FOOD: 1,
  NATURE: 1,
  ENTERTAINMENT: 1,
  SHOPPING: 1,
  NIGHTLIFE: 1,
};

// Длительность посещения по категории — тоже эвристика (см. kinds-map.ts
// для того же по деньгам): музей — дольше, смотровая площадка — короче.
const CATEGORY_DURATION_MINUTES: Record<Category, number> = {
  HISTORY: 60,
  ARCHITECTURE: 40,
  CULTURE: 90,
  FOOD: 60,
  NATURE: 50,
  ENTERTAINMENT: 90,
  SHOPPING: 70,
  NIGHTLIFE: 100,
};

@Injectable()
export class GenerationService {
  private readonly logger = new Logger(GenerationService.name);

  constructor(
    private prisma: PrismaService,
    private places: PlacesService,
    private weather: WeatherService,
  ) {}

  private countNights(startDate: Date, endDate: Date): number {
    const ms = endDate.getTime() - startDate.getTime();
    const diffDays = Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24)));
    return Math.max(1, diffDays);
  }

  private countTripDays(startDate: Date, endDate: Date): number {
    const ms = endDate.getTime() - startDate.getTime();
    const diffDays = Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24)));
    return Math.max(1, diffDays + 1);
  }

  private async setStep(tripId: string, currentStep: string) {
    await this.prisma.trip.update({ where: { id: tripId }, data: { currentStep } });
  }

  private distanceKm(
    first: { latitude: number; longitude: number },
    second: { latitude: number; longitude: number },
  ): number {
    const earthRadiusKm = 6371;
    const latitudeDelta = ((second.latitude - first.latitude) * Math.PI) / 180;
    const longitudeDelta = ((second.longitude - first.longitude) * Math.PI) / 180;
    const firstLatitude = (first.latitude * Math.PI) / 180;
    const secondLatitude = (second.latitude * Math.PI) / 180;
    const arc = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDelta / 2) ** 2;

    return earthRadiusKm * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
  }

  private walkingMinutes(
    first: { latitude: number; longitude: number },
    second: { latitude: number; longitude: number },
  ): number {
    const walkingDistanceKm = this.distanceKm(first, second) * CITY_ROUTE_DETOUR_FACTOR;
    return Math.max(5, Math.round((walkingDistanceKm / WALKING_SPEED_KMH) * 60));
  }

  private resolveActivityCost(category: Category, placeAvgCost: unknown): number {
    if (placeAvgCost !== null && placeAvgCost !== undefined) {
      const numeric = Number(placeAvgCost);
      if (Number.isFinite(numeric) && numeric >= 0) {
        return Math.round(numeric);
      }
    }
    return Math.max(0, CATEGORY_COST_HEURISTIC[category] ?? 0);
  }

  private placeFingerprint(place: { name?: unknown; latitude?: number; longitude?: number }): string {
    const rawName = typeof place?.name === 'string' ? place.name : String(place?.name ?? '');
    return `${rawName.trim().toLowerCase()}|${Number(place?.latitude ?? 0).toFixed(5)}|${Number(place?.longitude ?? 0).toFixed(5)}`;
  }

  private orderByWalkingDistance<T extends { category?: Category; place: { latitude: number; longitude: number } }>(
    items: T[],
    origin: { latitude: number; longitude: number },
  ): T[] {
    if (items.length <= 1) return [...items];

    const centralItems = items.filter(
      (item) => this.distanceKm(origin, item.place) <= CENTRAL_START_RADIUS_KM,
    );
    const startCandidates = centralItems.length ? centralItems : items;
    const totalFood = items.filter((item) => item.category === 'FOOD').length;
    const totalNonFood = items.length - totalFood;
    const preferredStartPool = totalFood > totalNonFood
      ? startCandidates.filter((item) => item.category === 'FOOD')
      : startCandidates;
    const effectiveStartPool = preferredStartPool.length > 0 ? preferredStartPool : startCandidates;

    const first = effectiveStartPool[Math.floor(Math.random() * effectiveStartPool.length)];
    const remaining = items.filter((item) => item !== first);
    const ordered: T[] = [];
    ordered.push(first);
    let current = first.place;

    while (remaining.length > 0) {
      const previousCategory = ordered[ordered.length - 1].category;
      const remainingFood = remaining.filter((item) => item.category === 'FOOD').length;
      const remainingNonFood = remaining.length - remainingFood;

      let allowedCandidates = remaining;
      if (previousCategory === 'FOOD' && remainingNonFood > 0) {
        allowedCandidates = remaining.filter((item) => item.category !== 'FOOD');
      } else if (previousCategory !== 'FOOD' && remainingFood > remainingNonFood && remainingFood > 0) {
        allowedCandidates = remaining.filter((item) => item.category === 'FOOD');
      }

      let nearestCandidate = allowedCandidates[0];
      let nearestDistance = Number.POSITIVE_INFINITY;

      for (const item of allowedCandidates) {
        const distance = this.distanceKm(current, item.place);
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestCandidate = item;
        }
      }

      const removeIndex = remaining.indexOf(nearestCandidate);
      const [nearest] = remaining.splice(removeIndex, 1);
      ordered.push(nearest);
      current = nearest.place;
    }

    return ordered;
  }

  async generateForTrip(tripId: string): Promise<void> {
    const trip = await this.prisma.trip.findUniqueOrThrow({
      where: { id: tripId },
      include: { preferences: true },
    });

    await this.prisma.trip.update({
      where: { id: tripId },
      data: { status: 'GENERATING', currentStep: 'Получаем информацию о городе' },
    });

    try {
      const point = await this.places.geocodeCity(trip.city);
      if (!point) {
        throw new Error(`Не удалось найти город «${trip.city}»`);
      }
      await this.prisma.trip.update({
        where: { id: tripId },
        data: {
          latitude: point.lat,
          longitude: point.lon,
          country: trip.country ?? point.country ?? null,
        },
      });

      await this.setStep(tripId, 'Подбираем места');
      const categories = trip.preferences.map((p) => p.category);
      const selectedCategories = categories.length ? categories : DEFAULT_CATEGORIES;
      const tripDays = this.countTripDays(trip.startDate, trip.endDate);
      const perDay = ACTIVITIES_PER_DAY[trip.pace];
      const forecast = await this.weather.getDailyForecast(point.lat, point.lon, trip.startDate);
      const totalNeeded = tripDays * perDay;
      // берём с запасом по каждой категории — часть отсеется дублями,
      // но ограничиваем пул, чтобы не превышать лимит Geoapify (500) на длинных поездках
      const perCategoryLimit = Math.min(
        MAX_POOL_PER_CATEGORY,
        Math.max(3, Math.ceil((totalNeeded * 1.3) / Math.max(1, selectedCategories.length))),
      );

      const byCategory = await this.places.fetchAndCachePlaces(
        trip.city,
        point,
        selectedCategories,
        perCategoryLimit,
      );

      const isTightBudget = Number(trip.budget) < totalNeeded * 300;
      const selectedGroups = byCategory
        .filter((group) => group.places.length > 0)
        .map((group) => ({
          category: group.category,
          places: isTightBudget
            ? [...group.places].sort(
                (a, b) => this.resolveActivityCost(group.category, a.avgCost) - this.resolveActivityCost(group.category, b.avgCost),
              )
            : group.places,
        }))
        .sort((a, b) => {
          if (!isTightBudget) return 0;
          const costA = CATEGORY_COST_HEURISTIC[a.category] ?? 0;
          const costB = CATEGORY_COST_HEURISTIC[b.category] ?? 0;
          return costA - costB;
        });
      const categoryLimit = Math.max(1, Math.ceil(totalNeeded / Math.max(1, selectedGroups.length)));
      const categoryCounts = new Map<Category, number>();
      const pool: { category: Category; place: (typeof byCategory)[number]['places'][number] }[] = [];

      if (isTightBudget) {
        let remainingBudget = Math.max(0, Number(trip.budget));
        const allCandidates = selectedGroups
          .flatMap((group) => group.places.map((place) => ({
            category: group.category,
            place,
            cost: this.resolveActivityCost(group.category, place.avgCost),
          })))
          .sort((a, b) => a.cost - b.cost);

        for (const item of allCandidates) {
          if (pool.length >= totalNeeded) break;
          if (item.cost === 0 || item.cost <= remainingBudget) {
            pool.push({ category: item.category, place: item.place });
            remainingBudget -= item.cost;
          }
        }

        if (pool.length < perDay) {
          for (const item of allCandidates) {
            if (pool.length >= perDay) break;
            if (!pool.some((existing) => existing.place.id === item.place.id)) {
              pool.push({ category: item.category, place: item.place });
            }
          }
        }
      } else {
        const hasNonFoodGroups = selectedGroups.some((group) => group.category !== 'FOOD');
        const totalNonFoodPlaces = selectedGroups
          .filter((group) => group.category !== 'FOOD')
          .reduce((sum, group) => sum + group.places.length, 0);
        const maxFoodPlaces = hasNonFoodGroups
          ? Math.max(1, Math.min(Math.floor(totalNeeded / 2), totalNonFoodPlaces))
          : totalNeeded;

        for (let round = 0; pool.length < totalNeeded && round < categoryLimit; round++) {
          for (const group of selectedGroups) {
            if (pool.length >= totalNeeded) break;
            if (group.category === 'FOOD' && (categoryCounts.get('FOOD') ?? 0) >= maxFoodPlaces) {
              continue;
            }
            const place = group.places[round];
            if (!place) continue;
            pool.push({ category: group.category, place });
            categoryCounts.set(group.category, (categoryCounts.get(group.category) ?? 0) + 1);
          }
        }

        if (pool.length < totalNeeded) {
          for (const group of byCategory) {
            for (const place of group.places) {
              if (pool.length >= totalNeeded) break;
              if (group.category === 'FOOD' && hasNonFoodGroups && (categoryCounts.get('FOOD') ?? 0) >= maxFoodPlaces) {
                continue;
              }
              if (!pool.some((item) => item.place.id === place.id)) {
                pool.push({ category: group.category, place });
                categoryCounts.set(group.category, (categoryCounts.get(group.category) ?? 0) + 1);
              }
            }
          }
        }
      }

      const uniquePool = pool.filter((item, index, items) => {
        const key = this.placeFingerprint(item.place);
        return items.findIndex((candidate) => this.placeFingerprint(candidate.place) === key) === index;
      });

      await this.setStep(tripId, 'Оптимизируем маршрут');
      // TODO: здесь по-хорошему должна быть настоящая оптимизация порядка
      // посещения по расстоянию (например, ближайший сосед / 2-opt).
      // Пока порядок внутри дня — как пришло из pool (по рейтингу/категории).

      await this.prisma.tripDay.deleteMany({ where: { tripId } });

      // Раскладка по дням без дублей: учитывает плохую погоду и помнит уже
      // занятые места (см. distribute-days.ts)
      const poorWeatherByDay = Array.from({ length: tripDays }, (_, index) => {
      const date = new Date(trip.startDate);
      date.setDate(date.getDate() + index);
      return forecast.get(date.toISOString().slice(0, 10))?.isPoorWeather ?? false;
      });
      const selectionByDay = distributeItemsAcrossDays(uniquePool, perDay, poorWeatherByDay, true);
      const freePool = uniquePool.filter((item) => this.resolveActivityCost(item.category, item.place.avgCost) === 0);
      const tripBudget = Math.max(0, Number(trip.budget));
      let runningSpend = 0;

      for (let dayNumber = 1; dayNumber <= tripDays; dayNumber++) {
        const date = new Date(trip.startDate);
        date.setDate(date.getDate() + (dayNumber - 1));

        const day = await this.prisma.tripDay.create({ data: { tripId, dayNumber, date } });

        const currentDaySelection = selectionByDay[dayNumber - 1] ?? [];
        const daytimeItems = currentDaySelection.filter((item) => item.category !== 'NIGHTLIFE');
        const nightlifeItems = currentDaySelection.filter((item) => item.category === 'NIGHTLIFE');

        const orderedDaytime = this.orderByWalkingDistance(
          daytimeItems,
          { latitude: point.lat, longitude: point.lon },
        );
        const lastDaytimePoint = orderedDaytime.length > 0
          ? orderedDaytime[orderedDaytime.length - 1].place
          : { latitude: point.lat, longitude: point.lon };
        const orderedNightlife = this.orderByWalkingDistance(nightlifeItems, lastDaytimePoint);

        const dayItems = [...orderedDaytime, ...orderedNightlife];

        let minutesCursor = DAY_START_MINUTES;
        const activityRows: Prisma.ActivityCreateManyInput[] = [];
        const dayPlaceIds = new Set(dayItems.map((item) => item.place.id));
        for (let idx = 0; idx < dayItems.length; idx++) {
          let { category, place } = dayItems[idx];
          let cost = this.resolveActivityCost(category, place.avgCost);
          if (isTightBudget && runningSpend + cost > tripBudget && freePool.length > 0) {
            const freeReplacement =
              freePool.find((candidate) => !dayPlaceIds.has(candidate.place.id)) ??
              freePool[idx % freePool.length];
            if (freeReplacement) {
              dayPlaceIds.delete(place.id);
              category = freeReplacement.category;
              place = freeReplacement.place;
              dayPlaceIds.add(place.id);
              cost = 0;
            }
          }
          if (category === 'NIGHTLIFE') {
            minutesCursor = Math.max(minutesCursor, 20 * 60);
          }
          const duration = CATEGORY_DURATION_MINUTES[category] ?? 60;
          const travel = idx < dayItems.length - 1
            ? this.walkingMinutes(place, dayItems[idx + 1].place)
            : 0;
          runningSpend += cost;

          const start = new Date(date);
          start.setHours(0, minutesCursor, 0, 0);
          const end = new Date(start.getTime() + duration * 60_000);

          activityRows.push({
            tripDayId: day.id,
            placeId: place.id,
            orderIndex: idx,
            startTime: start,
            endTime: end,
            durationMinutes: duration,
            travelToNextMinutes: travel,
            cost,
          });

          minutesCursor += duration + travel;
        }
        if (activityRows.length > 0) {
          await this.prisma.activity.createMany({ data: activityRows });
        }
      }

      if (forecast.size > 0) {
        await this.setStep(tripId, 'Погода учтена в маршруте');
      }

      await this.setStep(tripId, 'Рассчитываем бюджет');
      const activities = await this.prisma.activity.findMany({
        where: { tripDay: { tripId } },
      });
      const estimatedSpend = activities.reduce((sum, a) => sum + Number(a.cost), 0);

      await this.setStep(tripId, 'Формируем описание');
      // TODO: сюда встанет вызов AI-модуля (см. assistant/) — персонализация
      // описаний по месту вместо голых данных из OpenTripMap.

      await this.prisma.trip.update({
        where: { id: tripId },
        data: { status: 'READY', currentStep: null, estimatedSpend },
      });
    } catch (err) {
      const cause = (err as any)?.cause?.message ? ` (причина: ${(err as any).cause.message})` : '';
      this.logger.error(`Генерация путешествия ${tripId} упала: ${(err as Error).message}${cause}`);
      const failureReason = (err as Error).message.includes('Не удалось найти город')
        ? 'Направление не найдено'
        : null;
      // updateMany не бросает, если путешествие уже удалили во время генерации
      await this.prisma.trip.updateMany({
        where: { id: tripId },
        data: { status: 'FAILED', currentStep: failureReason },
      });
    }
  }

  async regenerateDay(tripId: string, dayNumber: number): Promise<void> {
    const trip = await this.prisma.trip.findUniqueOrThrow({
      where: { id: tripId },
      include: {
        preferences: true,
        days: { include: { activities: true } },
      },
    });
    const day = trip.days.find((item) => item.dayNumber === dayNumber);
    if (!day) throw new Error(`День ${dayNumber} не найден`);

    const point = trip.latitude !== null && trip.longitude !== null
      ? { lat: trip.latitude, lon: trip.longitude }
      : await this.places.geocodeCity(trip.city);
    if (!point) throw new Error(`Не удалось определить координаты города «${trip.city}»`);

    const categories = trip.preferences.map((preference) => preference.category);
    const selectedCategories: Category[] = categories.length ? categories : DEFAULT_CATEGORIES;
    const perDay = ACTIVITIES_PER_DAY[trip.pace];
    const byCategory = await this.places.fetchAndCachePlaces(
      trip.city,
      point,
      selectedCategories,
      Math.max(3, perDay * 2),
    );
    const usedByOtherDays = new Set(
      trip.days
        .filter((item) => item.id !== day.id)
        .flatMap((item) => item.activities.map((activity) => activity.placeId)),
    );
    const balancedCandidates = selectBalancedDayItems(byCategory, perDay, usedByOtherDays);
    const uniqueCandidates = balancedCandidates.filter(
      (item, index, items) => items.findIndex((candidate) => candidate.place.id === item.place.id) === index,
    );
    const daytimeCandidates = uniqueCandidates.filter((item) => item.category !== 'NIGHTLIFE');
    const nightlifeCandidates = uniqueCandidates.filter((item) => item.category === 'NIGHTLIFE');

    const orderedDaytime = this.orderByWalkingDistance(
      daytimeCandidates,
      { latitude: point.lat, longitude: point.lon },
    );
    const lastDaytimePoint = orderedDaytime.length > 0
      ? orderedDaytime[orderedDaytime.length - 1].place
      : { latitude: point.lat, longitude: point.lon };
    const orderedNightlife = this.orderByWalkingDistance(nightlifeCandidates, lastDaytimePoint);

    const dayItems = [...orderedDaytime, ...orderedNightlife];

    await this.prisma.activity.deleteMany({ where: { tripDayId: day.id } });

    let minutesCursor = DAY_START_MINUTES;
    for (let index = 0; index < dayItems.length; index++) {
      const { category, place } = dayItems[index];
      if (category === 'NIGHTLIFE') {
        minutesCursor = Math.max(minutesCursor, 20 * 60);
      }
      const duration = CATEGORY_DURATION_MINUTES[category] ?? 60;
      const travel = index < dayItems.length - 1
        ? this.walkingMinutes(dayItems[index].place, dayItems[index + 1].place)
        : 0;
      const cost = this.resolveActivityCost(category, place.avgCost);
      const start = new Date(day.date);
      start.setHours(0, minutesCursor, 0, 0);
      const end = new Date(start.getTime() + duration * 60_000);

      await this.prisma.activity.create({
        data: {
          tripDayId: day.id,
          placeId: place.id,
          orderIndex: index,
          startTime: start,
          endTime: end,
          durationMinutes: duration,
          travelToNextMinutes: travel,
          cost,
        },
      });
      minutesCursor += duration + travel;
    }

    const activities = await this.prisma.activity.findMany({ where: { tripDay: { tripId } } });
    const estimatedSpend = activities.reduce((sum, activity) => sum + Number(activity.cost), 0);
    await this.prisma.trip.update({ where: { id: tripId }, data: { estimatedSpend } });
  }
}
