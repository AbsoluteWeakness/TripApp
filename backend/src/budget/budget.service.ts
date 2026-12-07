import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Category } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CATEGORY_COST_HEURISTIC } from '../places/kinds-map';
import {
  buildDayScheduleTimings,
  centroidOf,
  distanceKm,
  GeoCoord,
  optimizeDayRoute,
} from '../trips/route-optimize';

const FREE_CATEGORIES: Category[] = ['NATURE', 'ARCHITECTURE', 'SHOPPING'];

@Injectable()
export class BudgetService {
  constructor(private prisma: PrismaService) {}

  private resolvePlaceCost(category: Category, avgCost: unknown): number {
    if (avgCost !== null && avgCost !== undefined) {
      const numeric = Number(avgCost);
      if (Number.isFinite(numeric) && numeric >= 0) {
        return Math.round(numeric);
      }
    }
    return Math.max(0, CATEGORY_COST_HEURISTIC[category] ?? 0);
  }

  private async getOwnedTrip(tripId: string, userId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      include: {
        days: {
          include: { activities: { include: { place: true } } },
          orderBy: { dayNumber: 'asc' },
        },
      },
    });
    if (!trip) throw new NotFoundException('Путешествие не найдено');
    if (trip.userId !== userId) throw new ForbiddenException('Это не ваше путешествие');
    return trip;
  }

  async summary(tripId: string, userId: string) {
    const trip = await this.getOwnedTrip(tripId, userId);

    const byDay = trip.days.map((day) => ({
      dayNumber: day.dayNumber,
      spend: day.activities.reduce((sum, a) => sum + Number(a.cost), 0),
    }));

    const estimatedSpend = byDay.reduce((sum, d) => sum + d.spend, 0);
    const budget = Number(trip.budget);

    return {
      budget,
      estimatedSpend,
      remaining: budget - estimatedSpend,
      byDay,
    };
  }

  async optimize(tripId: string, userId: string) {
    const trip = await this.getOwnedTrip(tripId, userId);
    const budget = Number(trip.budget);
    const activities = trip.days.flatMap((day) => day.activities);
    let estimatedSpend = activities.reduce((sum, activity) => sum + Number(activity.cost), 0);
    let changed = 0;

    if (estimatedSpend > budget) {
      const usedPlaceIds = new Set(activities.map((activity) => activity.placeId));
      const dayPlaceIdsMap = new Map<string, Set<string>>();
      const dayCentroidMap = new Map<string, GeoCoord | null>();

      for (const day of trip.days) {
        dayPlaceIdsMap.set(day.id, new Set(day.activities.map((a) => a.placeId)));
        const validCoords = day.activities
          .map((a) => a.place)
          .filter((p) => Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude));
        dayCentroidMap.set(
          day.id,
          validCoords.length > 0
            ? centroidOf(validCoords, validCoords[0])
            : null,
        );
      }

      const categories = [
        ...new Set([
          ...activities.map((activity) => activity.place.category),
          ...FREE_CATEGORIES,
        ]),
      ];
      const rawAlternatives = await this.prisma.place.findMany({
        where: {
          city: trip.city,
          category: { in: categories },
        },
      });
      const alternatives = rawAlternatives
        .map((place) => ({
          ...place,
          effectiveCost: this.resolvePlaceCost(place.category, place.avgCost),
        }))
        .sort((a, b) => a.effectiveCost - b.effectiveCost);

      const changedDayIds = new Set<string>();
      const dayOfActivity = new Map<string, typeof trip.days[number]>();
      for (const day of trip.days) {
        for (const activity of day.activities) {
          dayOfActivity.set(activity.id, day);
        }
      }

      for (const activity of [...activities].sort((first, second) => Number(second.cost) - Number(first.cost))) {
        if (estimatedSpend <= budget) break;
        const currentCost = Number(activity.cost);
        const day = dayOfActivity.get(activity.id);
        const dayCentroid = day ? dayCentroidMap.get(day.id) ?? null : null;
        const dayPlaceIds = day ? dayPlaceIdsMap.get(day.id) : undefined;

        const sortByCostAndProximity = (list: typeof alternatives) => {
          if (!dayCentroid) return list;
          return [...list].sort((a, b) => {
            if (a.effectiveCost !== b.effectiveCost) {
              return a.effectiveCost - b.effectiveCost;
            }
            const distA = Number.isFinite(a.latitude) && Number.isFinite(a.longitude)
              ? distanceKm(dayCentroid, a)
              : Number.POSITIVE_INFINITY;
            const distB = Number.isFinite(b.latitude) && Number.isFinite(b.longitude)
              ? distanceKm(dayCentroid, b)
              : Number.POSITIVE_INFINITY;
            return distA - distB;
          });
        };

        const orderedAlts = sortByCostAndProximity(alternatives);
        const alternative =
          orderedAlts.find(
            (place) =>
              place.category === activity.place.category &&
              place.effectiveCost < currentCost &&
              !usedPlaceIds.has(place.id),
          ) ??
          orderedAlts.find(
            (place) =>
              place.effectiveCost < currentCost &&
              !usedPlaceIds.has(place.id),
          ) ??
          orderedAlts.find(
            (place) =>
              place.effectiveCost === 0 &&
              place.effectiveCost < currentCost &&
              !(dayPlaceIds?.has(place.id)),
          ) ??
          orderedAlts.find(
            (place) =>
              place.effectiveCost === 0 &&
              place.effectiveCost < currentCost,
          );
        if (!alternative) continue;

        await this.prisma.activity.update({
          where: { id: activity.id },
          data: { placeId: alternative.id, cost: alternative.effectiveCost },
        });
        usedPlaceIds.add(alternative.id);
        if (dayPlaceIds) {
          dayPlaceIds.delete(activity.placeId);
          dayPlaceIds.add(alternative.id);
        }
        activity.placeId = alternative.id;
        activity.place = alternative;
        estimatedSpend -= currentCost - alternative.effectiveCost;
        changed += 1;
        if (day) changedDayIds.add(day.id);
      }

      for (const day of trip.days) {
        if (!changedDayIds.has(day.id) || day.activities.length === 0) continue;
        const allCoordsValid = day.activities.every(
          (a) => Number.isFinite(a.place?.latitude) && Number.isFinite(a.place?.longitude),
        );
        if (!allCoordsValid) continue;

        const origin: GeoCoord =
          Number.isFinite(trip.latitude) && Number.isFinite(trip.longitude)
            ? { latitude: Number(trip.latitude), longitude: Number(trip.longitude) }
            : { latitude: day.activities[0].place.latitude, longitude: day.activities[0].place.longitude };

        const items = day.activities.map((a) => ({
          activity: a,
          category: a.place.category,
          place: a.place,
        }));
        const daytime = optimizeDayRoute(
          items.filter((i) => i.category !== 'NIGHTLIFE'),
          origin,
        );
        const lastDaytime = daytime.length > 0 ? daytime[daytime.length - 1].place : origin;
        const nightlife = optimizeDayRoute(
          items.filter((i) => i.category === 'NIGHTLIFE'),
          lastDaytime,
        );
        const reordered = [...daytime, ...nightlife];
        const timings = buildDayScheduleTimings(reordered, day.date);

        for (let idx = 0; idx < reordered.length; idx++) {
          await this.prisma.activity.update({
            where: { id: reordered[idx].activity.id },
            data: timings[idx],
          });
        }
      }
    }

    await this.prisma.trip.update({
      where: { id: tripId },
      data: { estimatedSpend },
    });

    const updatedTrip = await this.prisma.trip.findUniqueOrThrow({
      where: { id: tripId },
      include: {
        preferences: true,
        days: {
          orderBy: { dayNumber: 'asc' },
          include: { activities: { orderBy: { orderIndex: 'asc' }, include: { place: true } } },
        },
      },
    });

    const overBudget = estimatedSpend > budget;
    const warning = overBudget
      ? 'Невозможно полностью уложиться в указанный бюджет с текущим набором активностей. Увеличьте бюджет или удалите часть платных мест.'
      : null;

    return {
      ...(await this.summary(tripId, userId)),
      changed,
      overBudget,
      warning,
      trip: updatedTrip,
    };
  }
}
