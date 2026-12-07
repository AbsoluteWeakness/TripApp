import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Category } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CATEGORY_COST_HEURISTIC } from '../places/kinds-map';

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

      for (const activity of [...activities].sort((first, second) => Number(second.cost) - Number(first.cost))) {
        if (estimatedSpend <= budget) break;
        const currentCost = Number(activity.cost);
        const alternative =
          alternatives.find(
            (place) =>
              place.category === activity.place.category &&
              place.effectiveCost < currentCost &&
              !usedPlaceIds.has(place.id),
          ) ??
          alternatives.find(
            (place) =>
              place.effectiveCost < currentCost &&
              !usedPlaceIds.has(place.id),
          ) ??
          alternatives.find(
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
        estimatedSpend -= currentCost - alternative.effectiveCost;
        changed += 1;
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
