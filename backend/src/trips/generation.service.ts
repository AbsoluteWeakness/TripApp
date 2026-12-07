import { Injectable, Logger } from '@nestjs/common';
import { Category, Pace, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlacesService } from '../places/places.service';
import { WeatherService } from './weather.service';
import { CATEGORY_COST_HEURISTIC } from '../places/kinds-map';
import { selectBalancedDayItems } from './distribute-days';
import {
  buildDayScheduleTimings,
  centroidOf,
  clusterDaysByProximity,
  distanceKm,
  optimizeDayRoute,
} from './route-optimize';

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
      // берём с запасом по каждой категории — чтобы кластеризация по районам имела выбор даже на последние дни,
      // но ограничиваем пул, чтобы не превышать лимит Geoapify (500) на длинных поездках
      const perCategoryLimit = Math.min(
        MAX_POOL_PER_CATEGORY,
        Math.max(6, Math.ceil((totalNeeded * 2) / Math.max(1, selectedCategories.length))),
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
        const poolTarget = Math.min(totalNeeded * 2, MAX_POOL_PER_CATEGORY * Math.max(1, selectedGroups.length));
        const hasNonFoodGroups = selectedGroups.some((group) => group.category !== 'FOOD');
        const totalNonFoodPlaces = selectedGroups
          .filter((group) => group.category !== 'FOOD')
          .reduce((sum, group) => sum + group.places.length, 0);
        const maxFoodPlaces = hasNonFoodGroups
          ? Math.max(1, Math.min(Math.floor(poolTarget / 2), totalNonFoodPlaces))
          : poolTarget;

        for (let round = 0; pool.length < poolTarget && round < categoryLimit * 2; round++) {
          for (const group of selectedGroups) {
            if (pool.length >= poolTarget) break;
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

      await this.prisma.tripDay.deleteMany({ where: { tripId } });

      // Кластеризация по районам + учёт плохой погоды + 2-opt оптимизация порядка
      const poorWeatherByDay = Array.from({ length: tripDays }, (_, index) => {
        const date = new Date(trip.startDate);
        date.setDate(date.getDate() + index);
        return forecast.get(date.toISOString().slice(0, 10))?.isPoorWeather ?? false;
      });
      const cityOrigin = { latitude: point.lat, longitude: point.lon };
      const selectionByDay = clusterDaysByProximity(uniquePool, perDay, poorWeatherByDay, cityOrigin, true);
      const freePool = uniquePool.filter((item) => this.resolveActivityCost(item.category, item.place.avgCost) === 0);
      const tripBudget = Math.max(0, Number(trip.budget));
      let runningSpend = 0;

      for (let dayNumber = 1; dayNumber <= tripDays; dayNumber++) {
        const date = new Date(trip.startDate);
        date.setDate(date.getDate() + (dayNumber - 1));

        const day = await this.prisma.tripDay.create({ data: { tripId, dayNumber, date } });

        const currentDaySelection = selectionByDay[dayNumber - 1] ?? [];
        const dayPlaceIds = new Set(currentDaySelection.map((item) => item.place.id));
        const dayCentroid = centroidOf(
          currentDaySelection.map((item) => item.place),
          cityOrigin,
        );
        const nearbyFreePool = [...freePool].sort(
          (a, b) => distanceKm(dayCentroid, a.place) - distanceKm(dayCentroid, b.place),
        );
        const budgetAdjusted = currentDaySelection.map((item, idx) => {
          let { category, place } = item;
          let cost = this.resolveActivityCost(category, place.avgCost);
          if (isTightBudget && runningSpend + cost > tripBudget && nearbyFreePool.length > 0) {
            const freeReplacement =
              nearbyFreePool.find((candidate) => !dayPlaceIds.has(candidate.place.id)) ??
              nearbyFreePool[idx % nearbyFreePool.length];
            if (freeReplacement) {
              dayPlaceIds.delete(place.id);
              category = freeReplacement.category;
              place = freeReplacement.place;
              dayPlaceIds.add(place.id);
              cost = 0;
            }
          }
          runningSpend += cost;
          return { category, place, cost };
        });

        const daytimeItems = budgetAdjusted.filter((item) => item.category !== 'NIGHTLIFE');
        const nightlifeItems = budgetAdjusted.filter((item) => item.category === 'NIGHTLIFE');

        const orderedDaytime = optimizeDayRoute(daytimeItems, cityOrigin);
        const lastDaytimePoint = orderedDaytime.length > 0
          ? orderedDaytime[orderedDaytime.length - 1].place
          : cityOrigin;
        const orderedNightlife = optimizeDayRoute(nightlifeItems, lastDaytimePoint);

        const dayItems = [...orderedDaytime, ...orderedNightlife];
        const timings = buildDayScheduleTimings(dayItems, date);
        const activityRows: Prisma.ActivityCreateManyInput[] = dayItems.map((item, idx) => ({
          tripDayId: day.id,
          placeId: item.place.id,
          ...timings[idx],
          cost: item.cost,
        }));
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
    const cityOrigin = { latitude: point.lat, longitude: point.lon };
    const daytimeCandidates = uniqueCandidates.filter((item) => item.category !== 'NIGHTLIFE');
    const nightlifeCandidates = uniqueCandidates.filter((item) => item.category === 'NIGHTLIFE');

    const orderedDaytime = optimizeDayRoute(daytimeCandidates, cityOrigin);
    const lastDaytimePoint = orderedDaytime.length > 0
      ? orderedDaytime[orderedDaytime.length - 1].place
      : cityOrigin;
    const orderedNightlife = optimizeDayRoute(nightlifeCandidates, lastDaytimePoint);

    const dayItems = [...orderedDaytime, ...orderedNightlife];
    const timings = buildDayScheduleTimings(dayItems, day.date);

    await this.prisma.activity.deleteMany({ where: { tripDayId: day.id } });

    for (let index = 0; index < dayItems.length; index++) {
      const { category, place } = dayItems[index];
      const cost = this.resolveActivityCost(category, place.avgCost);
      await this.prisma.activity.create({
        data: {
          tripDayId: day.id,
          placeId: place.id,
          ...timings[index],
          cost,
        },
      });
    }

    const activities = await this.prisma.activity.findMany({ where: { tripDay: { tripId } } });
    const estimatedSpend = activities.reduce((sum, activity) => sum + Number(activity.cost), 0);
    await this.prisma.trip.update({ where: { id: tripId }, data: { estimatedSpend } });
  }
}
