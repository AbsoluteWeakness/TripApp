import { Category } from '@prisma/client';
import {
  buildDayScheduleTimings,
  clusterDaysByProximity,
  optimizeDayRoute,
  totalRouteDistanceKm,
} from '../../src/trips/route-optimize';

describe('route-optimize (#3)', () => {
  const origin = { latitude: 55.75, longitude: 37.62 };

  it('clusters places by district across days instead of mixing opposite ends of the city', () => {
    // 4 points near city center (55.75, 37.62) and 4 points 10km north (55.84, 37.62)
    const center = [0, 1, 2, 3].map((i) => ({
      category: (['HISTORY', 'CULTURE', 'FOOD', 'NATURE'] as Category[])[i],
      place: {
        id: `center-${i}`,
        latitude: 55.75 + i * 0.002,
        longitude: 37.62 + i * 0.002,
      },
    }));
    const north = [0, 1, 2, 3].map((i) => ({
      category: (['HISTORY', 'CULTURE', 'FOOD', 'NATURE'] as Category[])[i],
      place: {
        id: `north-${i}`,
        latitude: 55.84 + i * 0.002,
        longitude: 37.62 + i * 0.002,
      },
    }));

    // Interleave them deliberately to simulate shuffled pool
    const interleaved = center.flatMap((c, idx) => [c, north[idx]]);
    const days = clusterDaysByProximity(interleaved, 4, [false, false], origin, false);

    expect(days).toHaveLength(2);
    expect(days[0].every((item) => item.place.id.startsWith('center-'))).toBe(true);
    expect(days[1].every((item) => item.place.id.startsWith('north-'))).toBe(true);
  });

  it('replaces outdoor activities in poor weather with the nearest indoor candidates', () => {
    const pool = [
      { category: 'NATURE' as Category, place: { id: 'p-nature', latitude: 55.75, longitude: 37.62 } },
      { category: 'HISTORY' as Category, place: { id: 'p-hist', latitude: 55.751, longitude: 37.621 } },
      { category: 'CULTURE' as Category, place: { id: 'p-indoor-near', latitude: 55.752, longitude: 37.622 } },
      { category: 'CULTURE' as Category, place: { id: 'p-indoor-far', latitude: 55.85, longitude: 37.75 } },
    ];

    const [day1] = clusterDaysByProximity(pool, 2, [true], origin, false);
    const ids = day1.map((item) => item.place.id);
    expect(ids).toContain('p-indoor-near');
    expect(ids).not.toContain('p-nature');
    expect(ids).not.toContain('p-indoor-far');
  });

  it('refines route with 2-opt and prevents consecutive FOOD places', () => {
    const items = [
      { category: 'HISTORY' as Category, place: { id: 'a', latitude: 55.750, longitude: 37.620 } },
      { category: 'FOOD' as Category, place: { id: 'b', latitude: 55.760, longitude: 37.640 } },
      { category: 'CULTURE' as Category, place: { id: 'c', latitude: 55.752, longitude: 37.622 } },
      { category: 'FOOD' as Category, place: { id: 'd', latitude: 55.758, longitude: 37.638 } },
      { category: 'NATURE' as Category, place: { id: 'e', latitude: 55.754, longitude: 37.624 } },
    ];

    const optimized = optimizeDayRoute(items, origin);
    expect(optimized).toHaveLength(5);

    // No consecutive FOOD items
    for (let i = 1; i < optimized.length; i++) {
      expect(optimized[i].category === 'FOOD' && optimized[i - 1].category === 'FOOD').toBe(false);
    }

    // Strictly better or equal to original unoptimized distance
    expect(totalRouteDistanceKm(optimized)).toBeLessThan(totalRouteDistanceKm(items));
  });

  it('builds valid timings and schedules NIGHTLIFE from 20:00', () => {
    const items = [
      { category: 'HISTORY' as Category, place: { latitude: 55.75, longitude: 37.62 } },
      { category: 'NIGHTLIFE' as Category, place: { latitude: 55.755, longitude: 37.625 } },
    ];
    const timings = buildDayScheduleTimings(items, new Date('2027-05-01T00:00:00.000Z'));
    expect(timings[0].orderIndex).toBe(0);
    expect(timings[0].travelToNextMinutes).toBeGreaterThanOrEqual(5);
    expect(timings[1].startTime.getHours()).toBeGreaterThanOrEqual(20);
    expect(timings[1].travelToNextMinutes).toBe(0);
  });
});
