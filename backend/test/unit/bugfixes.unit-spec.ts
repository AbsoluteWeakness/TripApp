import { ConfigService } from '@nestjs/config';
import { Category, Pace } from '@prisma/client';
import { BudgetService } from '../../src/budget/budget.service';
import { PlacesService } from '../../src/places/places.service';
import { GenerationService } from '../../src/trips/generation.service';

describe('Bugfixes (#11-#14, #16)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('PlacesService', () => {
    const prismaMock = { place: { upsert: jest.fn() } } as any;
    const configMock = { get: jest.fn().mockReturnValue('test-key') } as unknown as ConfigService;

    it('rejects gibberish or low-confidence city geocoding results (#14)', async () => {
      const service = new PlacesService(prismaMock, configMock);
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          features: [
            {
              geometry: { coordinates: [10, 20] },
              properties: { result_type: 'street', rank: { confidence: 0.2 } },
            },
          ],
        }),
      } as Response);

      expect(await service.geocodeCity('123456')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();

      expect(await service.geocodeCity('asdfghjkl')).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('caps Geoapify places limit at 500 and requests lang=ru (#11, #12)', async () => {
      const service = new PlacesService(prismaMock, configMock);
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          features: [
            {
              geometry: { coordinates: [139.7, 35.6] },
              properties: {
                place_id: 'tokyo-1',
                name: '浅草寺',
                name_international: { en: 'Senso-ji' },
                categories: ['tourism.sights'],
              },
            },
            {
              geometry: { coordinates: [139.8, 35.7] },
              properties: {
                place_id: 'tokyo-2',
                name: 'Tokyo Tower',
                name_international: { ru: 'Токийская башня' },
                categories: ['tourism.sights'],
              },
            },
          ],
        }),
      } as Response);

      prismaMock.place.upsert.mockImplementation(async ({ create }: any) => ({ id: create.externalId, ...create }));

      const groups = await service.fetchAndCachePlaces(
        'Tokyo',
        { lat: 35.6, lon: 139.7 },
        ['HISTORY'],
        2000,
      );

      const requestedUrl = new URL(String(fetchSpy.mock.calls[0][0]));
      expect(Number(requestedUrl.searchParams.get('limit'))).toBe(500);
      expect(requestedUrl.searchParams.get('lang')).toBe('ru');

      const names = groups[0].places.map((p) => p.name);
      expect(names).toContain('Токийская башня');
      expect(names).toContain('浅草寺 (Senso-ji)');
    });

    it('translates non-Cyrillic place names and descriptions into Russian when available (#11)', async () => {
      const service = new PlacesService(prismaMock, configMock);
      jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('api.geoapify.com')) {
          return {
            ok: true,
            json: async () => ({
              features: [
                {
                  geometry: { coordinates: [139.7, 35.6] },
                  properties: {
                    place_id: 'tokyo-3',
                    name: '福田家',
                    formatted: 'Fukudaya, Токио, Япония',
                    categories: ['catering.restaurant'],
                  },
                },
              ],
            }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => [
            [['Семья Фукуда', '福田家']],
          ],
        } as Response;
      });

      prismaMock.place.upsert.mockImplementation(async ({ create }: any) => ({ id: create.externalId, ...create }));

      const groups = await service.fetchAndCachePlaces(
        'Tokyo',
        { lat: 35.6, lon: 139.7 },
        ['FOOD'],
        5,
      );

      expect(groups[0].places[0].name).toBe('Семья Фукуда');
      expect(groups[0].places[0].description).toBe('Fukudaya, Токио, Япония');
    });

    it('translates mixed-script descriptions containing non-Latin characters alongside Cyrillic (#11)', async () => {
      const service = new PlacesService(prismaMock, configMock);
      jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('api.geoapify.com')) {
          return {
            ok: true,
            json: async () => ({
              features: [
                {
                  geometry: { coordinates: [139.7, 35.6] },
                  properties: {
                    place_id: 'tokyo-4',
                    name: '百度石',
                    formatted: '百度石, Тюо, Япония',
                    categories: ['tourism.sights'],
                  },
                },
              ],
            }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => [
            [['Байду камень\nБайду камень, Тюо, Япония', '百度石\n百度石, Тюо, Япония']],
          ],
        } as Response;
      });

      prismaMock.place.upsert.mockImplementation(async ({ create }: any) => ({ id: create.externalId, ...create }));

      const groups = await service.fetchAndCachePlaces(
        'Tokyo',
        { lat: 35.6, lon: 139.7 },
        ['HISTORY'],
        5,
      );

      expect(groups[0].places[0].name).toBe('Байду камень');
      expect(groups[0].places[0].description).toBe('Байду камень, Тюо, Япония');
    });
  });

  describe('GenerationService', () => {
    it('uses varied category costs on long trips and diverse default categories when no tags are selected (#13, #16)', async () => {
      const createdActivities: any[] = [];
      const prismaMock: any = {
        trip: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'trip-1',
            city: 'Казань',
            country: null,
            latitude: 55.79,
            longitude: 49.11,
            startDate: new Date('2026-11-01T00:00:00.000Z'),
            endDate: new Date('2026-11-20T00:00:00.000Z'),
            travelers: 2,
            budget: 5000,
            pace: Pace.RELAXED,
            preferences: [],
            days: [
              {
                id: 'day-1',
                dayNumber: 1,
                date: new Date('2026-11-01T00:00:00.000Z'),
                activities: [],
              },
            ],
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        activity: {
          deleteMany: jest.fn().mockResolvedValue({}),
          create: jest.fn().mockImplementation(async ({ data }) => {
            createdActivities.push(data);
            return data;
          }),
          findMany: jest.fn().mockImplementation(async () => createdActivities),
        },
      };

      const placesMock: any = {
        fetchAndCachePlaces: jest.fn().mockImplementation(async (_city, _point, categories: Category[]) =>
          categories.map((category, index) => ({
            category,
            places: [
              {
                id: `place-${category}`,
                name: `Place ${category}`,
                category,
                latitude: 55.79 + index * 0.001,
                longitude: 49.11 + index * 0.001,
                avgCost: null,
              },
            ],
          })),
        ),
      };

      const weatherMock: any = { getDailyForecast: jest.fn().mockResolvedValue(new Map()) };
      const service = new GenerationService(prismaMock, placesMock, weatherMock);

      await service.regenerateDay('trip-1', 1);

      const requestedCategories = placesMock.fetchAndCachePlaces.mock.calls[0][2];
      expect(requestedCategories.length).toBeGreaterThan(1);

      const distinctCosts = new Set(createdActivities.map((a) => a.cost));
      expect(distinctCosts.size).toBeGreaterThan(1);
    });

    it('never schedules FOOD places consecutively when non-FOOD places are available', async () => {
      const createdActivities: any[] = [];
      const placeById = new Map<string, { category: Category }>();
      const prismaMock: any = {
        trip: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'trip-food',
            city: 'Токио',
            country: null,
            latitude: 35.68,
            longitude: 139.76,
            startDate: new Date('2026-11-01T00:00:00.000Z'),
            endDate: new Date('2026-11-02T00:00:00.000Z'),
            travelers: 1,
            budget: 30000,
            pace: Pace.MEDIUM,
            preferences: [{ category: 'FOOD' }, { category: 'HISTORY' }],
            days: [
              {
                id: 'day-1',
                dayNumber: 1,
                date: new Date('2026-11-01T00:00:00.000Z'),
                activities: [],
              },
            ],
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        activity: {
          deleteMany: jest.fn().mockResolvedValue({}),
          create: jest.fn().mockImplementation(async ({ data }) => {
            createdActivities.push(data);
            return data;
          }),
          findMany: jest.fn().mockImplementation(async () => createdActivities),
        },
      };

      const placesMock: any = {
        fetchAndCachePlaces: jest.fn().mockImplementation(async () => [
          {
            category: 'FOOD' as Category,
            places: [0, 1, 2].map((i) => {
              const p = { id: `food-${i}`, name: `Food ${i}`, category: 'FOOD' as Category, latitude: 35.68 + i * 0.0001, longitude: 139.76, avgCost: null };
              placeById.set(p.id, p);
              return p;
            }),
          },
          {
            category: 'HISTORY' as Category,
            places: [0, 1, 2].map((i) => {
              const p = { id: `hist-${i}`, name: `Hist ${i}`, category: 'HISTORY' as Category, latitude: 35.72 + i * 0.0001, longitude: 139.80, avgCost: null };
              placeById.set(p.id, p);
              return p;
            }),
          },
        ]),
      };

      const weatherMock: any = { getDailyForecast: jest.fn().mockResolvedValue(new Map()) };
      const service = new GenerationService(prismaMock, placesMock, weatherMock);

      await service.regenerateDay('trip-food', 1);

      const orderedCategories = createdActivities.map((a) => placeById.get(a.placeId)?.category);
      expect(orderedCategories).toHaveLength(6);
      for (let i = 1; i < orderedCategories.length; i++) {
        expect(orderedCategories[i] === 'FOOD' && orderedCategories[i - 1] === 'FOOD').toBe(false);
      }
    });
  });

  describe('BudgetService', () => {
    it('replaces paid activities with free alternatives even when avgCost is null and returns warning when still over budget (#16)', async () => {
      const tripRecord = {
        id: 'trip-1',
        userId: 'user-1',
        city: 'Казань',
        budget: 100,
        days: [
          {
            id: 'day-1',
            dayNumber: 1,
            activities: [
              {
                id: 'act-1',
                placeId: 'p-food',
                cost: 900,
                place: { id: 'p-food', category: 'FOOD', avgCost: null },
              },
              {
                id: 'act-2',
                placeId: 'p-culture',
                cost: 500,
                place: { id: 'p-culture', category: 'CULTURE', avgCost: null },
              },
            ],
          },
        ],
      };

      const prismaMock: any = {
        trip: {
          findUnique: jest.fn().mockResolvedValue(tripRecord),
          update: jest.fn().mockResolvedValue({}),
          findUniqueOrThrow: jest.fn().mockResolvedValue(tripRecord),
        },
        place: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'p-nature', category: 'NATURE', avgCost: null },
          ]),
        },
        activity: {
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const act = tripRecord.days[0].activities.find((a) => a.id === where.id);
            if (act) {
              act.placeId = data.placeId;
              act.cost = data.cost;
            }
            return act;
          }),
        },
      };

      const service = new BudgetService(prismaMock);
      const result = await service.optimize('trip-1', 'user-1');

      expect(result.changed).toBe(2);
      expect(result.overBudget).toBe(false);
      expect(result.warning).toBeNull();
    });

    it('returns warning when budget cannot be met even after optimization (#16)', async () => {
      const tripRecord = {
        id: 'trip-2',
        userId: 'user-1',
        city: 'Казань',
        budget: 100,
        days: [
          {
            id: 'day-1',
            dayNumber: 1,
            activities: [
              {
                id: 'act-1',
                placeId: 'p-food',
                cost: 900,
                place: { id: 'p-food', category: 'FOOD', avgCost: null },
              },
            ],
          },
        ],
      };

      const prismaMock: any = {
        trip: {
          findUnique: jest.fn().mockResolvedValue(tripRecord),
          update: jest.fn().mockResolvedValue({}),
          findUniqueOrThrow: jest.fn().mockResolvedValue(tripRecord),
        },
        place: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'p-history', category: 'HISTORY', avgCost: null },
          ]),
        },
        activity: {
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const act = tripRecord.days[0].activities.find((a) => a.id === where.id);
            if (act) {
              act.placeId = data.placeId;
              act.cost = data.cost;
            }
            return act;
          }),
        },
      };

      const service = new BudgetService(prismaMock);
      const result = await service.optimize('trip-2', 'user-1');

      expect(result.changed).toBe(1);
      expect(result.overBudget).toBe(true);
      expect(result.warning).toContain('Невозможно полностью уложиться в указанный бюджет');
    });
  });
});
