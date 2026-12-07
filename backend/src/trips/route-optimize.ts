import { Category } from '@prisma/client';
import { adjustDayForPoorWeather, DayItem } from './weather-adjust';

export const DAY_START_MINUTES = 9 * 60; // 09:00
export const NIGHTLIFE_START_MINUTES = 20 * 60; // 20:00
export const WALKING_SPEED_KMH = 4.5;
export const CITY_ROUTE_DETOUR_FACTOR = 1.25;
export const CENTRAL_START_RADIUS_KM = 4;

export const CATEGORY_DURATION_MINUTES: Record<Category, number> = {
  HISTORY: 60,
  ARCHITECTURE: 40,
  CULTURE: 90,
  FOOD: 60,
  NATURE: 50,
  ENTERTAINMENT: 90,
  SHOPPING: 70,
  NIGHTLIFE: 100,
};

export interface GeoCoord {
  latitude: number;
  longitude: number;
}

export function distanceKm(first: GeoCoord, second: GeoCoord): number {
  const earthRadiusKm = 6371;
  const latitudeDelta = ((second.latitude - first.latitude) * Math.PI) / 180;
  const longitudeDelta = ((second.longitude - first.longitude) * Math.PI) / 180;
  const firstLatitude = (first.latitude * Math.PI) / 180;
  const secondLatitude = (second.latitude * Math.PI) / 180;
  const arc =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDelta / 2) ** 2;

  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

export function walkingMinutes(first: GeoCoord, second: GeoCoord): number {
  const walkingDistanceKm = distanceKm(first, second) * CITY_ROUTE_DETOUR_FACTOR;
  return Math.max(5, Math.round((walkingDistanceKm / WALKING_SPEED_KMH) * 60));
}

export function centroidOf(points: GeoCoord[], fallback: GeoCoord): GeoCoord {
  if (points.length === 0) return fallback;
  const sum = points.reduce(
    (acc, point) => ({
      latitude: acc.latitude + point.latitude,
      longitude: acc.longitude + point.longitude,
    }),
    { latitude: 0, longitude: 0 },
  );
  return {
    latitude: sum.latitude / points.length,
    longitude: sum.longitude / points.length,
  };
}

export function totalRouteDistanceKm<T extends { place: GeoCoord }>(items: T[]): number {
  let total = 0;
  for (let i = 0; i < items.length - 1; i++) {
    total += distanceKm(items[i].place, items[i + 1].place);
  }
  return total;
}

function hasConsecutiveFood<T extends { category?: Category }>(items: T[]): boolean {
  for (let i = 1; i < items.length; i++) {
    if (items[i].category === 'FOOD' && items[i - 1].category === 'FOOD') {
      return true;
    }
  }
  return false;
}

function buildGreedyTour<T extends { category?: Category; place: GeoCoord }>(
  items: T[],
  startItem: T,
): T[] {
  const remaining = items.filter((item) => item !== startItem);
  const ordered: T[] = [startItem];
  let current = startItem.place;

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
      const dist = distanceKm(current, item.place);
      if (dist < nearestDistance) {
        nearestDistance = dist;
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

function applyTwoOpt<T extends { category?: Category; place: GeoCoord }>(
  initialTour: T[],
  enforceNoConsecutiveFood: boolean,
): T[] {
  if (initialTour.length <= 3) return [...initialTour];

  let tour = [...initialTour];
  let bestDistance = totalRouteDistanceKm(tour);
  let improved = true;

  while (improved) {
    improved = false;
    for (let i = 0; i < tour.length - 2; i++) {
      for (let j = i + 2; j < tour.length; j++) {
        const candidate = [
          ...tour.slice(0, i + 1),
          ...tour.slice(i + 1, j + 1).reverse(),
          ...tour.slice(j + 1),
        ];
        if (enforceNoConsecutiveFood && hasConsecutiveFood(candidate)) {
          continue;
        }
        const candidateDistance = totalRouteDistanceKm(candidate);
        if (candidateDistance + 1e-6 < bestDistance) {
          tour = candidate;
          bestDistance = candidateDistance;
          improved = true;
        }
      }
    }
  }

  return tour;
}

/**
 * Оптимизирует порядок точек внутри дня с помощью Nearest Neighbor + 2-opt,
 * сохраняя инвариант: заведения категории FOOD не идут подряд, если в дне
 * достаточно мест других категорий.
 */
export function optimizeDayRoute<T extends { category?: Category; place: GeoCoord }>(
  items: T[],
  origin: GeoCoord,
): T[] {
  if (items.length <= 1) return [...items];

  const totalFood = items.filter((item) => item.category === 'FOOD').length;
  const totalNonFood = items.length - totalFood;
  const canAvoidConsecutiveFood = totalFood <= totalNonFood + 1;

  const centralItems = items.filter(
    (item) => distanceKm(origin, item.place) <= CENTRAL_START_RADIUS_KM,
  );
  const startBase = centralItems.length > 0 ? centralItems : items;
  const preferredStart =
    totalFood > totalNonFood
      ? startBase.filter((item) => item.category === 'FOOD')
      : startBase;
  const startCandidates = preferredStart.length > 0 ? preferredStart : startBase;

  let bestTour: T[] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const startItem of startCandidates) {
    const greedy = buildGreedyTour(items, startItem);
    const refined = applyTwoOpt(greedy, canAvoidConsecutiveFood);
    if (canAvoidConsecutiveFood && hasConsecutiveFood(refined)) {
      continue;
    }
    const routeDist = totalRouteDistanceKm(refined);
    const tieBreaker = distanceKm(origin, refined[0].place) * 0.05;
    const score = routeDist + tieBreaker;
    if (score < bestScore) {
      bestScore = score;
      bestTour = refined;
    }
  }

  if (bestTour) return bestTour;

  const fallbackGreedy = buildGreedyTour(items, startCandidates[0]);
  return applyTwoOpt(fallbackGreedy, false);
}

/**
 * Группирует пул мест в компактные дневные кластеры по географической близости,
 * балансируя категории внутри дня и заменяя уличные активности при плохой погоде
 * ближайшими крытыми объектами того же района.
 */
export function clusterDaysByProximity<TPlace extends GeoCoord & { id: string }>(
  pool: DayItem<TPlace>[],
  perDay: number,
  poorWeatherByDay: boolean[],
  origin: GeoCoord,
  allowRepeats = false,
): DayItem<TPlace>[][] {
  if (poorWeatherByDay.length === 0) return [];
  if (pool.length === 0) return poorWeatherByDay.map(() => []);

  const usedIds = new Set<string>();
  const formedClusters: DayItem<TPlace>[][] = [];
  const maxFoodPerDay = Math.max(1, Math.floor(perDay / 2));
  const CATEGORY_REPEAT_PENALTY_KM = 1.2;
  const DENSITY_RADIUS_KM = 2.5;

  const pickSeed = (remaining: DayItem<TPlace>[], isFirstDay: boolean): DayItem<TPlace> => {
    if (isFirstDay) {
      let best = remaining[0];
      let bestDist = Number.POSITIVE_INFINITY;
      for (const item of remaining) {
        const dist = distanceKm(origin, item.place);
        if (dist < bestDist) {
          bestDist = dist;
          best = item;
        }
      }
      return best;
    }

    let best = remaining[0];
    let bestNeighbors = -1;
    let bestOriginDist = Number.POSITIVE_INFINITY;

    for (const candidate of remaining) {
      let neighbors = 0;
      for (const other of remaining) {
        if (other !== candidate && distanceKm(candidate.place, other.place) <= DENSITY_RADIUS_KM) {
          neighbors += 1;
        }
      }
      const distToOrigin = distanceKm(origin, candidate.place);
      if (
        neighbors > bestNeighbors ||
        (neighbors === bestNeighbors && distToOrigin < bestOriginDist)
      ) {
        bestNeighbors = neighbors;
        bestOriginDist = distToOrigin;
        best = candidate;
      }
    }

    return best;
  };

  return poorWeatherByDay.map((isPoorWeather, dayIndex) => {
    const remaining = pool.filter(({ place }) => !usedIds.has(place.id));

    if (remaining.length === 0) {
      if (!allowRepeats || formedClusters.length === 0) return [];
      const template = formedClusters[dayIndex % formedClusters.length];
      return isPoorWeather
        ? adjustDayForPoorWeather(template, pool)
        : [...template];
    }

    const seed = pickSeed(remaining, dayIndex === 0);
    const daySelection: DayItem<TPlace>[] = [seed];
    const pickedInDayIds = new Set<string>([seed.place.id]);
    const categoryCounts = new Map<Category, number>([[seed.category, 1]]);

    while (daySelection.length < perDay) {
      const available = remaining.filter(({ place }) => !pickedInDayIds.has(place.id));
      if (available.length === 0) break;

      const centroid = centroidOf(
        daySelection.map((item) => item.place),
        origin,
      );
      const currentFoodCount = categoryCounts.get('FOOD') ?? 0;
      const hasNonFood = available.some((item) => item.category !== 'FOOD');
      const candidates =
        currentFoodCount >= maxFoodPerDay && hasNonFood
          ? available.filter((item) => item.category !== 'FOOD')
          : available;

      let bestItem = candidates[0];
      let bestScore = Number.POSITIVE_INFINITY;
      for (const item of candidates) {
        const dist = distanceKm(centroid, item.place);
        const repeatCount = categoryCounts.get(item.category) ?? 0;
        const score = dist + repeatCount * CATEGORY_REPEAT_PENALTY_KM;
        if (score < bestScore) {
          bestScore = score;
          bestItem = item;
        }
      }

      daySelection.push(bestItem);
      pickedInDayIds.add(bestItem.place.id);
      categoryCounts.set(bestItem.category, (categoryCounts.get(bestItem.category) ?? 0) + 1);
    }

    let finalSelection = daySelection;
    if (isPoorWeather) {
      const centroid = centroidOf(
        daySelection.map((item) => item.place),
        origin,
      );
      const nearbyRemaining = remaining
        .filter(({ place }) => !pickedInDayIds.has(place.id))
        .sort((a, b) => distanceKm(centroid, a.place) - distanceKm(centroid, b.place));
      finalSelection = adjustDayForPoorWeather(daySelection, [...daySelection, ...nearbyRemaining]);
    }

    if (allowRepeats && finalSelection.length < perDay && pool.length > finalSelection.length) {
      const centroid = centroidOf(
        finalSelection.map((item) => item.place),
        origin,
      );
      const selectedIds = new Set(finalSelection.map(({ place }) => place.id));
      const additional = pool
        .filter(({ place }) => !selectedIds.has(place.id))
        .sort((a, b) => distanceKm(centroid, a.place) - distanceKm(centroid, b.place))
        .slice(0, perDay - finalSelection.length);
      finalSelection = [...finalSelection, ...additional];
    }

    finalSelection.forEach(({ place }) => usedIds.add(place.id));
    formedClusters.push(finalSelection);
    return finalSelection;
  });
}

export function buildDayScheduleTimings<T extends { category: Category; place: GeoCoord }>(
  orderedItems: T[],
  date: Date,
) {
  let minutesCursor = DAY_START_MINUTES;
  return orderedItems.map((item, index) => {
    if (item.category === 'NIGHTLIFE') {
      minutesCursor = Math.max(minutesCursor, NIGHTLIFE_START_MINUTES);
    }
    const durationMinutes = CATEGORY_DURATION_MINUTES[item.category] ?? 60;
    const travelToNextMinutes =
      index < orderedItems.length - 1
        ? walkingMinutes(item.place, orderedItems[index + 1].place)
        : 0;

    const startTime = new Date(date);
    startTime.setHours(0, minutesCursor, 0, 0);
    const endTime = new Date(startTime.getTime() + durationMinutes * 60_000);

    minutesCursor += durationMinutes + travelToNextMinutes;
    return {
      orderIndex: index,
      startTime,
      endTime,
      durationMinutes,
      travelToNextMinutes,
    };
  });
}
