import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Category, Place, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CATEGORY_COST_HEURISTIC, CATEGORY_TO_KINDS, parseRate } from './kinds-map';

const BASE_URL = 'https://api.geoapify.com/v2';
const REQUEST_GAP_MS = 250;
const GEOAPIFY_MAX_LIMIT = 500;
const KNOWN_NIGHTLIFE_NAMES = ['телега'];

interface GeoPoint {
  lat: number;
  lon: number;
  country?: string;
}

interface RawSearchResult {
  id: string;
  name: string;
  point: { lat: number; lon: number };
  rate?: number | string;
  preview?: { source?: string };
  description?: string | null;
  address?: Record<string, string>;
  categories?: string[];
  priceLevel?: number | string;
  openingHours?: Record<string, unknown> | null;
  openNow?: boolean | null;
  status?: string | null;
  permanentlyClosed?: boolean;
}

interface RawPlaceDetails {
  id: string;
  name: string;
  point: { lat: number; lon: number };
  rate?: number | string;
  preview?: { source?: string };
  description?: string | null;
  address?: Record<string, string>;
  categories?: string[];
  priceLevel?: number | string;
  openingHours?: Record<string, unknown> | null;
  openNow?: boolean | null;
  status?: string | null;
  permanentlyClosed?: boolean;
}

@Injectable()
export class PlacesService {
  private readonly logger = new Logger(PlacesService.name);
  private readonly apiKey: string | undefined;
  private readonly translationCache = new Map<string, string>();

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {
    this.apiKey = this.config.get<string>('GEOAPIFY_API_KEY');
  }

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private estimateAverageCost(category: Category, priceLevel: number | string | undefined): number | null {
    const parsedLevel = typeof priceLevel === 'number' ? priceLevel : Number.parseFloat(String(priceLevel ?? ''));
    if (!Number.isFinite(parsedLevel) || parsedLevel <= 0) return null;
    const baseCost = CATEGORY_COST_HEURISTIC[category] ?? 0;
    return Math.round(baseCost * Math.min(4, parsedLevel) / 2);
  }

  private assertApiKey() {
    if (!this.apiKey) {
      throw new Error(
        'GEOAPIFY_API_KEY не задан в .env — зарегистрируйте ключ на myprojects.geoapify.com',
      );
    }
  }

  private asSafeText(value: unknown, fallback = ''): string {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
    return fallback;
  }

  private extractLocalizedName(properties: Record<string, any>): string {
    const raw = properties.datasource?.raw ?? {};
    const ruName = this.asSafeText(
      properties.name_international?.ru ?? raw['name:ru'] ?? properties.name_ru,
      '',
    );
    const baseName = this.asSafeText(properties.name, '');
    const latinName = this.asSafeText(
      properties.name_international?.en ?? raw['name:en'] ?? raw.int_name,
      '',
    );

    if (ruName) return ruName;
    if (!baseName) return latinName || 'Unnamed place';

    const hasReadableLatinOrCyrillic = /[a-zA-Zа-яА-ЯёЁ]/.test(baseName);
    if (!hasReadableLatinOrCyrillic && latinName && latinName !== baseName) {
      return `${baseName} (${latinName})`;
    }
    return baseName;
  }

  private extractLocalizedDescription(properties: Record<string, any>): string | null {
    const raw = properties.datasource?.raw ?? {};
    const description = this.asSafeText(
      raw['description:ru'] ?? raw.description ?? properties.formatted,
      '',
    );
    return description || null;
  }

  private needsRussianTranslation(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || trimmed === 'Unnamed place') return false;
    const hasNonLatinNonCyrillicScript = /[\u0370-\u03FF\u0590-\u06FF\u0E00-\u0E7F\u10A0-\u10FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(trimmed);
    return !/[а-яА-ЯёЁ]/.test(trimmed) || hasNonLatinNonCyrillicScript;
  }

  private async translateChunkToRussian(texts: string[]): Promise<Map<string, string>> {
    const translated = new Map<string, string>();
    if (texts.length === 0) return translated;

    const normalizedInputs = texts.map((text) => text.replace(/\s*\n+\s*/g, ' ').trim());
    const joined = normalizedInputs.join('\n');
    const params = new URLSearchParams({
      client: 'gtx',
      sl: 'auto',
      tl: 'ru',
      dt: 't',
      q: joined,
    });

    try {
      const res = await fetch(`https://translate.googleapis.com/translate_a/single?${params.toString()}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res?.ok) return translated;

      const data = await res.json();
      if (!Array.isArray(data) || !Array.isArray(data[0])) return translated;

      const fullTranslated = data[0]
        .map((chunk: unknown) => (Array.isArray(chunk) && typeof chunk[0] === 'string' ? chunk[0] : ''))
        .join('');
      const lines = fullTranslated.split('\n').map((line: string) => line.trim());

      if (lines.length === texts.length) {
        texts.forEach((original, index) => {
          const result = lines[index];
          if (result) {
            translated.set(original, result);
          }
        });
      }
    } catch (err) {
      this.logger.warn(`translateChunkToRussian failed: ${(err as Error).message}`);
    }

    return translated;
  }

  private async translateTextsToRussian(texts: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const pending: string[] = [];

    for (const raw of texts) {
      const trimmed = raw.trim();
      if (!this.needsRussianTranslation(trimmed)) continue;
      const cached = this.translationCache.get(trimmed);
      if (cached) {
        result.set(trimmed, cached);
        continue;
      }
      if (!pending.includes(trimmed)) {
        pending.push(trimmed);
      }
    }

    const CHUNK_SIZE = 15;
    for (let i = 0; i < pending.length; i += CHUNK_SIZE) {
      const chunk = pending.slice(i, i + CHUNK_SIZE);
      const chunkResult = await this.translateChunkToRussian(chunk);
      for (const [source, target] of chunkResult.entries()) {
        if (this.translationCache.size > 2000) {
          this.translationCache.clear();
        }
        this.translationCache.set(source, target);
        result.set(source, target);
      }
    }

    return result;
  }

  private localizeCandidateText(text: string, translations: Map<string, string>): string {
    const trimmed = text.trim();
    const latinSuffixMatch = trimmed.match(/^(.*?)\s+\(([a-zA-Z0-9\s.'&-]+)\)$/);
    if (latinSuffixMatch) {
      const base = latinSuffixMatch[1].trim();
      const latin = latinSuffixMatch[2].trim();
      const translatedBase = translations.get(base);
      if (translatedBase && /[а-яА-ЯёЁ]/.test(translatedBase)) {
        return `${translatedBase} (${latin})`;
      }
    }
    return translations.get(trimmed) ?? trimmed;
  }

  private extractOpeningHours(properties: Record<string, any>): Record<string, unknown> | null {
    const candidates = [
      properties.opening_hours,
      properties.openingHours,
      properties.datasource?.raw?.opening_hours,
      properties.datasource?.raw?.openingHours,
      properties.hours,
      properties.hours_of_operation,
    ];

    for (const candidate of candidates) {
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return candidate as Record<string, unknown>;
      }
    }

    return null;
  }

  private extractOpenStatus(properties: Record<string, any>): { openNow?: boolean | null; status?: string | null; permanentlyClosed?: boolean } {
    const candidateStatus = this.asSafeText(
      properties.status ?? properties.closed ?? properties.permanently_closed ?? properties.datasource?.raw?.status ?? properties.datasource?.raw?.closed ?? properties.datasource?.raw?.permanently_closed,
      '',
    ).toLowerCase();

    const openingInfo = this.extractOpeningHours(properties);
    const openNow =
      typeof properties.open_now === 'boolean'
        ? properties.open_now
        : typeof properties.openNow === 'boolean'
          ? properties.openNow
          : typeof properties.datasource?.raw?.open_now === 'boolean'
            ? properties.datasource.raw.open_now
            : typeof properties.datasource?.raw?.openNow === 'boolean'
              ? properties.datasource.raw.openNow
              : typeof openingInfo?.open_now === 'boolean'
                ? openingInfo.open_now
                : typeof openingInfo?.openNow === 'boolean'
                  ? openingInfo.openNow
                  : null;

    const status = candidateStatus || (
      typeof properties.opening_hours === 'string'
        ? properties.opening_hours
        : typeof properties.openingHours === 'string'
          ? properties.openingHours
          : null
    );

    return {
      openNow,
      status: status || null,
      permanentlyClosed: Boolean(
        properties.permanently_closed
        || properties.datasource?.raw?.permanently_closed
        || candidateStatus.includes('permanently closed')
        || candidateStatus.includes('closed permanently')
      ),
    };
  }

  async geocodeCity(city: string): Promise<GeoPoint | null> {
    this.assertApiKey();
    const trimmedCity = city.trim();
    if (!/[a-zA-Zа-яА-ЯёЁ]{2,}/.test(trimmedCity)) {
      return null;
    }

    const params = new URLSearchParams({
      text: trimmedCity,
      type: 'city',
      lang: 'ru',
      limit: '1',
      apiKey: this.apiKey!,
    });
    const url = `https://api.geoapify.com/v1/geocode/search?${params.toString()}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) {
        this.logger.warn(`geocode(${city}) -> HTTP ${res.status}`);
        return null;
      }

      const data = await res.json();
      const feature = Array.isArray(data.features) ? data.features[0] : null;
      const properties = feature?.properties ?? {};
      const coordinates = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates : null;

      if (!coordinates || typeof coordinates[0] !== 'number' || typeof coordinates[1] !== 'number') {
        return null;
      }

      const allowedResultTypes = new Set([
        'city',
        'town',
        'village',
        'municipality',
        'county',
        'state',
        'suburb',
        'hamlet',
        'district',
      ]);
      const resultType = String(properties.result_type ?? '').toLowerCase();
      if (resultType && !allowedResultTypes.has(resultType)) {
        return null;
      }

      const importance = properties.rank?.importance;
      if ((resultType === 'village' || resultType === 'hamlet') && typeof importance === 'number' && importance < 0.25) {
        return null;
      }

      const confidence = properties.rank?.confidence;
      const matchType = properties.rank?.match_type;
      if (typeof confidence === 'number' && confidence < 0.5) {
        return null;
      }
      if (matchType === 'inner_part' && typeof confidence === 'number' && confidence < 0.7) {
        return null;
      }

      return {
        lat: coordinates[1],
        lon: coordinates[0],
        country: properties.country ?? undefined,
      };
    } catch (err) {
      const cause = (err as any)?.cause?.message ? ` (${(err as any).cause.message})` : '';
      this.logger.warn(`geocode(${city}) failed: ${(err as Error).message}${cause}`);
      return null;
    }
  }

  private async searchByCategory(
    point: GeoPoint,
    category: Category,
    limit: number,
  ): Promise<RawSearchResult[]> {
    this.assertApiKey();
    const kinds = CATEGORY_TO_KINDS[category];
    const safeLimit = Math.max(1, Math.min(limit, GEOAPIFY_MAX_LIMIT));
    const params = new URLSearchParams({
      categories: kinds,
      filter: `circle:${point.lon},${point.lat},8000`,
      limit: String(safeLimit),
      lang: 'ru',
      apiKey: this.apiKey!,
    });
    const url = `${BASE_URL}/places?${params.toString()}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        const errorBody = await res.text();
        this.logger.warn(`places(${category}) -> HTTP ${res.status}: ${errorBody.slice(0, 300)}`);
        return [];
      }

      const data = await res.json();
      const features = Array.isArray(data.features) ? data.features : [];

      return features
        .map((feature) => {
          const properties = feature.properties ?? {};
          const coordinates = Array.isArray(feature.geometry?.coordinates)
            ? feature.geometry.coordinates
            : [];

          const rawLon = typeof coordinates[0] === 'number'
            ? coordinates[0]
            : typeof properties.lon === 'number'
              ? properties.lon
              : Number.NaN;
          const rawLat = typeof coordinates[1] === 'number'
            ? coordinates[1]
            : typeof properties.lat === 'number'
              ? properties.lat
              : Number.NaN;

          if (!Number.isFinite(rawLat) || !Number.isFinite(rawLon)) {
            return null;
          }

          const lon = rawLon;
          const lat = rawLat;
          const openStatus = this.extractOpenStatus(properties);

          return {
            id: properties.place_id ?? `${properties.name ?? 'geoapify'}-${lon}-${lat}`,
            name: this.extractLocalizedName(properties),
            point: { lat, lon },
            rate: properties.rating,
            preview: properties.datasource?.raw?.image
              ? { source: properties.datasource.raw.image }
              : undefined,
            description: this.extractLocalizedDescription(properties),
            address: properties.formatted ? { formatted: properties.formatted } : undefined,
            categories: Array.isArray(properties.categories) ? properties.categories : [],
            priceLevel: properties.price_level ?? properties.datasource?.raw?.price_level,
            openingHours: this.extractOpeningHours(properties),
            openNow: openStatus.openNow,
            status: openStatus.status,
            permanentlyClosed: openStatus.permanentlyClosed,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
    } catch (err) {
      const cause = (err as any)?.cause?.message ? ` (${(err as any).cause.message})` : '';
      this.logger.warn(`places(${category}) failed: ${(err as Error).message}${cause}`);
      return [];
    }
  }

  /**
   * Ищет места по каждой выбранной категории, забирает подробности
   * только для нужного количества (perCategoryLimit), чтобы не делать
   * сотни дорогих подробных запросов на большой город.
   */
  async fetchAndCachePlaces(
    city: string,
    point: GeoPoint,
    categories: Category[],
    perCategoryLimit: number,
  ): Promise<{ category: Category; places: Place[] }[]> {
    const result: { category: Category; places: Place[] }[] = [];
    const usedExternalIds = new Set<string>();
    const usedNormalizedNames = new Set<string>();
    const usedNamesAndCoordinates = new Set<string>();

    for (const category of categories) {
      const candidateLimit = Math.min(Math.max(1, perCategoryLimit) * 3, GEOAPIFY_MAX_LIMIT);
      const candidates = await this.searchByCategory(point, category, candidateLimit);
      await this.sleep(REQUEST_GAP_MS);

      const ranked = candidates
        .filter((candidate) => this.matchesRequestedCategory(candidate, category))
        .map((c) => ({ ...c, _rate: parseRate(c.rate) }))
        .sort((a, b) => b._rate - a._rate)
        .slice(0, perCategoryLimit * 3);

      for (let index = ranked.length - 1; index > 0; index--) {
        const randomIndex = Math.floor(Math.random() * (index + 1));
        [ranked[index], ranked[randomIndex]] = [ranked[randomIndex], ranked[index]];
      }

      const sorted = ranked
        .filter((candidate) => {
          const candidateName = this.asSafeText(candidate.name, 'unnamed place');
          const normalizedName = candidateName.toLowerCase();
          const coordinateKey = `${normalizedName}|${Number(candidate.point?.lat ?? point.lat).toFixed(5)}|${Number(candidate.point?.lon ?? point.lon).toFixed(5)}`;
          if (
            usedExternalIds.has(candidate.id) ||
            usedNamesAndCoordinates.has(coordinateKey) ||
            usedNormalizedNames.has(normalizedName)
          ) {
            return false;
          }
          usedExternalIds.add(candidate.id);
          usedNormalizedNames.add(normalizedName);
          usedNamesAndCoordinates.add(coordinateKey);
          return true;
        })
        .slice(0, perCategoryLimit);

      const textsToTranslate: string[] = [];
      for (const candidate of sorted) {
        const name = this.asSafeText(candidate.name, '');
        const latinSuffixMatch = name.match(/^(.*?)\s+\(([a-zA-Z0-9\s.'&-]+)\)$/);
        textsToTranslate.push(latinSuffixMatch ? latinSuffixMatch[1].trim() : name);
        if (candidate.description) {
          textsToTranslate.push(candidate.description);
        }
      }
      const translations = await this.translateTextsToRussian(textsToTranslate);

      const places: Place[] = [];
      for (const candidate of sorted) {
        const localizedCandidate: RawPlaceDetails = {
          ...candidate,
          name: this.localizeCandidateText(candidate.name, translations),
          description: candidate.description
            ? (translations.get(candidate.description.trim()) ?? candidate.description)
            : null,
        };
        const saved = await this.upsertPlace(city, category, localizedCandidate);
        places.push(saved);
      }

      result.push({ category, places });
    }

    return result;
  }

  private matchesRequestedCategory(candidate: RawSearchResult, requested: Category): boolean {
    const categories = (candidate.categories ?? []).map((value) => this.asSafeText(value).toLowerCase());
    const name = this.asSafeText(candidate.name, '').toLowerCase();
    const searchableText = [
      this.asSafeText(candidate.name, ''),
      this.asSafeText(candidate.description, ''),
      this.asSafeText(candidate.address?.formatted, ''),
      ...categories,
    ].join(' ').toLowerCase();
    const unnamed = !name || name === 'unnamed place';
    const pathObject = categories.some((value) =>
      value.includes('path') || value.includes('footway') || value.includes('track') || value.includes('route'),
    );
    const candidateClosed =
      candidate.permanentlyClosed
      || (typeof candidate.openNow === 'boolean' && !candidate.openNow)
      || (typeof candidate.status === 'string' && /(closed|permanently closed|not open|temporarily closed)/i.test(candidate.status));
    const retailCenterHint = categories.some((value) =>
      value.includes('mall') || value.includes('shopping') || value.includes('supermarket') || value.includes('market') || value.includes('retail')
    ) || /(mall|shopping center|trade center|hypermarket|supermarket|marketplace|матрица|пятерочка)/i.test(searchableText);
    const utilityNonTouristicHint =
      categories.some((value) =>
        value.includes('fuel') ||
        value.includes('gas_station') ||
        value.includes('vehicle') ||
        value.includes('car_repair') ||
        value.includes('car_wash') ||
        value.includes('bank') ||
        value.includes('atm') ||
        value.includes('financial') ||
        value.includes('education.school') ||
        value.includes('education.kindergarten') ||
        value.includes('service.vehicle') ||
        value.includes('service.financial')
      ) ||
      /(лукойл|газпром|роснефть|татнефть|башнефть|азс|заправка|автосервис|шиномонтаж|автомойка|автозапчасти|авторемонт|\bсто\b|сбер|сбербанк|втб|банкомат|т-банк|тинькофф|альфа-банк|совкомбанк|райффайзен|\bбанк\b|школа|гимназия|лицей|детский сад|детсад|ясли)/i.test(searchableText);
    const nightlifeHint = /(bar|pub|club|nightclub|lounge|disco|караоке|бар|клуб|ночн|дискотек|телега)/i.test(searchableText)
      || KNOWN_NIGHTLIFE_NAMES.some((knownName) => name.includes(knownName));
    const nightlifeCategory = categories.some((value) =>
      value.includes('bar') || value.includes('pub') || value.includes('nightclub') || value.includes('nightlife') || value.includes('dance'),
    );

    if (candidateClosed) return false;
    if (unnamed || (requested === 'NATURE' && pathObject)) return false;
    if (requested === 'ARCHITECTURE' && (retailCenterHint || utilityNonTouristicHint)) return false;
    if (requested === 'FOOD') return !nightlifeHint && !nightlifeCategory;
    if (requested === 'NIGHTLIFE') return nightlifeHint || nightlifeCategory;
    return true;
  }

  private async upsertPlace(city: string, category: Category, details: RawPlaceDetails): Promise<Place> {
    const openingHours = details.openingHours as Prisma.InputJsonValue | undefined;

    return this.prisma.place.upsert({
      where: { source_externalId: { source: 'geoapify', externalId: details.id } },
      update: {
        name: details.name,
        category,
        latitude: details.point.lat,
        longitude: details.point.lon,
        rating: parseRate(details.rate),
        avgCost: this.estimateAverageCost(category, details.priceLevel),
        ...(openingHours ? { openingHours } : {}),
        imageUrl: details.preview?.source ?? null,
        description: details.description ?? details.address?.formatted ?? null,
      },
      create: {
        source: 'geoapify',
        externalId: details.id,
        name: details.name,
        city,
        category,
        latitude: details.point.lat,
        longitude: details.point.lon,
        rating: parseRate(details.rate),
        avgCost: this.estimateAverageCost(category, details.priceLevel),
        ...(openingHours ? { openingHours } : {}),
        imageUrl: details.preview?.source ?? null,
        description: details.description ?? details.address?.formatted ?? null,
      },
    });
  }
}