import express from "express";
import fetch from "node-fetch";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const app = express();
app.use(express.static("public"));

const SOFASCORE_BASE_URL = "https://www.sofascore.com/api/v1";
const LIVE_EVENTS_URL = `${SOFASCORE_BASE_URL}/sport/football/events/live`;
const LIVE_EVENTS_CACHE_MS = 30 * 1000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_LIST_PATH = path.join(__dirname, "fixtures.json");

const ENV_FIXTURE_IDS = (process.env.DEFAULT_FIXTURE_IDS || "13984974")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

const FALLBACK_FIXTURE_IDS = ENV_FIXTURE_IDS.length ? ENV_FIXTURE_IDS : ["6jb9E4O8jSLDhIBzNccZNZ"];

let cachedFixtureIds = null;
let cachedFixtureMtime = null;
let cachedLiveFixtureIds = [];
let cachedLiveIdsExpiresAt = 0;
const matchDangerState = new Map();

const sanitizeFixtureIds = (ids) =>
  [...new Set((ids || []).map((id) => id?.toString().trim()).filter(Boolean))];

const loadFixtureIdsFromFile = async () => {
  try {
    const stats = await fs.stat(FIXTURE_LIST_PATH);
    if (cachedFixtureIds && cachedFixtureMtime === stats.mtimeMs) {
      return cachedFixtureIds;
    }

    const raw = await fs.readFile(FIXTURE_LIST_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    const ids = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.fixtures)
      ? parsed.fixtures
      : [];

    cachedFixtureIds = sanitizeFixtureIds(ids);
    cachedFixtureMtime = stats.mtimeMs;

    if (!cachedFixtureIds.length) {
      console.log("[CONFIG] fixtures.json vazio, usando fallback");
      cachedFixtureIds = [...FALLBACK_FIXTURE_IDS];
    }

    return cachedFixtureIds;
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.log("[CONFIG] Erro ao carregar fixtures.json", error.message);
    }
    cachedFixtureIds = [...FALLBACK_FIXTURE_IDS];
    cachedFixtureMtime = null;
    return cachedFixtureIds;
  }
};

const fetchLiveFixtureIds = async () => {
  const now = Date.now();
  if (cachedLiveIdsExpiresAt > now && cachedLiveFixtureIds.length) {
    return cachedLiveFixtureIds;
  }

  const payload = await fetchJson(LIVE_EVENTS_URL);
  const events = Array.isArray(payload?.events) ? payload.events : [];

  const ids = sanitizeFixtureIds(
    events
      .filter((event) => !isFinishedStatus(event?.status))
      .map((event) => event?.id?.toString())
      .filter(Boolean)
  );

  cachedLiveFixtureIds = ids;
  cachedLiveIdsExpiresAt = now + LIVE_EVENTS_CACHE_MS;

  console.log("[AUTO] IDs ao vivo carregados", { total: ids.length });

  return ids;
};

const parseNumber = (value) => {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isNaN(num) ? null : num;
};

const parsePercentage = (value) => {
  if (value === null || value === undefined) return null;
  const normalized = value.toString().replace("%", "").replace(",", ".");
  const num = parseFloat(normalized);
  return Number.isNaN(num) ? null : num;
};

const flattenStatisticsItems = (statisticsPayload) => {
  const items = {};
  if (!statisticsPayload?.statistics) return items;

  for (const period of statisticsPayload.statistics) {
    for (const group of period?.groups || []) {
      for (const item of group?.statisticsItems || []) {
        if (!item?.key) continue;
        if (items[item.key]) continue;
        items[item.key] = item;
      }
    }
  }

  return items;
};

const getStatNumber = (statsMap, key, side) => {
  const entry = statsMap?.[key];
  if (!entry) return null;
  const valueKey = side === "away" ? "awayValue" : "homeValue";
  return parseNumber(entry[valueKey]);
};

const translateStatusLabel = (status) => {
  const type = status?.type;
  const description = status?.description || "";
  const normalized = description.toLowerCase();

  if (type === "finished") return "Encerrado";
  if (type === "notstarted") return "Pré-jogo";
  if (normalized.includes("halftime")) return "Intervalo";
  if (normalized.includes("1st half")) return "1º tempo";
  if (normalized.includes("2nd half")) return "2º tempo";
  if (normalized.includes("extra")) return "Prorrogação";
  if (normalized.includes("pen")) return "Pênaltis";

  return description || "–";
};

const computeMinuteFromEvent = (event) => {
  if (!event) return null;
  const statusType = event.status?.type;
  const description = event.status?.description?.toLowerCase() || "";

  if (statusType === "finished" || statusType === "notstarted") {
    return null;
  }

  if (description.includes("halftime")) {
    return event.defaultPeriodLength || 45;
  }

  if (description.includes("pen")) {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const periodStart =
    event.time?.currentPeriodStartTimestamp ?? event.currentPeriodStartTimestamp ?? event.startTimestamp;

  if (!periodStart) return null;

  const elapsed = Math.max(now - periodStart, 0);
  const periodLength = event.defaultPeriodLength || 45;
  const overtimeLength = event.defaultOvertimeLength || 15;

  let baseMinutes = 0;
  if (description.includes("2nd half")) {
    baseMinutes = periodLength;
  } else if (description.includes("1st extra") || description.includes("extra time")) {
    baseMinutes = periodLength * 2;
  } else if (description.includes("2nd extra")) {
    baseMinutes = periodLength * 2 + overtimeLength;
  }

  return baseMinutes + Math.floor(elapsed / 60);
};

const fetchJson = async (url, opts = {}) => {
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; NovoAlertaGol/2.0)",
        ...opts.headers,
      },
      method: opts.method || "GET",
    });

    if (response.status === 404) {
      console.log("[API] Recurso não encontrado", { url });
      return null;
    }

    if (!response.ok) {
      console.log("[API] Falha ao buscar dados", { url, status: response.status });
      return null;
    }

    if (response.status === 204 || response.headers.get("Content-Length") === "0") {
      return null;
    }

    return await response.json();
  } catch (error) {
    console.log("[API] Erro de rede", { url, error: error.message });
    return null;
  }
};

const sigmoid = (value, k = 8, shift = 0.3) => 1 / (1 + Math.exp(-k * (value - shift)));

const estimateDanger = (stats, prevEma = 0) => {
  const minutes = Math.max(1, Number(stats.minutes || 1));
  const shotsOn = Number(stats.shotsOn || 0);
  const shotsOff = Number(stats.shotsOff || 0);
  const corners = Number(stats.corners || 0);
  const attacks = Number(stats.attacks || 0);
  const finalThird = Number(stats.finalThirdPasses || 0);
  const foulsBox = Number(stats.foulsBox || 0);
  const possession = Number.isFinite(Number(stats.possession)) ? Number(stats.possession) : 50;

  const weights = {
    shotsOn: 1.0,
    shotsOff: 0.5,
    corners: 0.4,
    attacks: 0.8,
    finalThird: 0.6,
    foulsBox: 0.7,
  };

  const base =
    (weights.shotsOn * shotsOn +
      weights.shotsOff * shotsOff +
      weights.corners * corners +
      weights.attacks * attacks +
      weights.finalThird * finalThird +
      weights.foulsBox * foulsBox) /
    minutes;

  const possessionFactor = (possession || 50) / 50;
  const index = base * possessionFactor;

  const alpha = 0.35;
  const ema = alpha * index + (1 - alpha) * Number(prevEma || 0);

  const prob = sigmoid(ema, 8, 0.3);

  let label = "Muito baixa";
  if (prob >= 0.7) label = "Muito alta";
  else if (prob >= 0.45) label = "Alta";
  else if (prob >= 0.25) label = "Média";
  else if (prob >= 0.1) label = "Baixa";

  return {
    index: Number(index.toFixed(3)),
    ema: Number(ema.toFixed(3)),
    prob: Number((prob * 100).toFixed(1)),
    label,
  };
};

const isFinishedStatus = (status) => {
  const type = status?.type;
  if (type === "finished" || type === "postponed" || type === "cancelled" || type === "abandoned") {
    return true;
  }
  const description = status?.description?.toLowerCase() || "";
  return ["ended", "finished", "after", "postponed", "abandoned"].some((keyword) =>
    description.includes(keyword)
  );
};

const buildMatchFromFixture = async (fixtureId) => {
  const eventUrl = `${SOFASCORE_BASE_URL}/event/${encodeURIComponent(fixtureId)}`;
  const statsUrl = `${SOFASCORE_BASE_URL}/event/${encodeURIComponent(fixtureId)}/statistics`;

  try {
    const [eventPayload, statsPayload] = await Promise.all([fetchJson(eventUrl), fetchJson(statsUrl)]);

    if (!eventPayload?.event) {
      console.log("[API] Evento não encontrado", { fixtureId });
      return null;
    }

    const event = eventPayload.event;
    const status = event.status || {};
    const finished = isFinishedStatus(status);

    const statsMap = flattenStatisticsItems(statsPayload);

    const homeTeam = event.homeTeam?.name || "Time 1";
    const awayTeam = event.awayTeam?.name || "Time 2";

    const homeScore = parseNumber(event.homeScore?.display ?? event.homeScore?.current) ?? 0;
    const awayScore = parseNumber(event.awayScore?.display ?? event.awayScore?.current) ?? 0;

    const minute = finished ? null : computeMinuteFromEvent(event);

    const homeShots = getStatNumber(statsMap, "totalShotsOnGoal", "home") ?? 0;
    const awayShots = getStatNumber(statsMap, "totalShotsOnGoal", "away") ?? 0;
    const homeShotsOnTarget = getStatNumber(statsMap, "shotsOnGoal", "home") ?? 0;
    const awayShotsOnTarget = getStatNumber(statsMap, "shotsOnGoal", "away") ?? 0;
    const homeShotsOffTarget = getStatNumber(statsMap, "shotsOffGoal", "home") ?? 0;
    const awayShotsOffTarget = getStatNumber(statsMap, "shotsOffGoal", "away") ?? 0;
    const homeCorners = getStatNumber(statsMap, "cornerKicks", "home") ?? 0;
    const awayCorners = getStatNumber(statsMap, "cornerKicks", "away") ?? 0;
    const homeAttacks = getStatNumber(statsMap, "touchesInOppBox", "home") ?? 0;
    const awayAttacks = getStatNumber(statsMap, "touchesInOppBox", "away") ?? 0;
    const homeFinalThird = getStatNumber(statsMap, "finalThirdEntries", "home") ?? 0;
    const awayFinalThird = getStatNumber(statsMap, "finalThirdEntries", "away") ?? 0;
    const homeFoulsBox = getStatNumber(statsMap, "fouledFinalThird", "home") ?? 0;
    const awayFoulsBox = getStatNumber(statsMap, "fouledFinalThird", "away") ?? 0;

    const possessionHomeRaw = getStatNumber(statsMap, "ballPossession", "home");
    const possessionAwayRaw = getStatNumber(statsMap, "ballPossession", "away");

    const possessionHome =
      possessionHomeRaw !== null && possessionHomeRaw !== undefined ? `${possessionHomeRaw}%` : null;
    const possessionAway =
      possessionAwayRaw !== null && possessionAwayRaw !== undefined ? `${possessionAwayRaw}%` : null;

    const avgPossession = (() => {
      const values = [parseNumber(possessionHomeRaw), parseNumber(possessionAwayRaw)].filter(
        (value) => value !== null
      );
      if (!values.length) return 50;
      return values.reduce((acc, value) => acc + value, 0) / values.length;
    })();

    const minuteForDanger = Math.max(1, minute ?? 1);
    const previousDanger = matchDangerState.get(fixtureId) || { ema: 0 };

    const dangerMetrics = estimateDanger(
      {
        minutes: minuteForDanger,
        shotsOn: homeShotsOnTarget + awayShotsOnTarget,
        shotsOff: homeShotsOffTarget + awayShotsOffTarget,
        corners: homeCorners + awayCorners,
        attacks: homeAttacks + awayAttacks,
        finalThirdPasses: homeFinalThird + awayFinalThird,
        foulsBox: homeFoulsBox + awayFoulsBox,
        possession: avgPossession,
      },
      previousDanger.ema
    );

    if (finished) {
      matchDangerState.delete(fixtureId);
    } else {
      matchDangerState.set(fixtureId, { ema: dangerMetrics.ema });
    }

    const statusLabel = translateStatusLabel(status);

    const hasStats =
      [
        homeShots,
        awayShots,
        homeShotsOnTarget,
        awayShotsOnTarget,
        homeShotsOffTarget,
        awayShotsOffTarget,
        homeCorners,
        awayCorners,
        homeAttacks,
        awayAttacks,
        homeFinalThird,
        awayFinalThird,
      ].some((value) => value > 0) ||
      (possessionHomeRaw !== null && possessionHomeRaw !== undefined);

    console.log("[API] Evento processado", {
      fixtureId,
      homeTeam,
      awayTeam,
      homeScore,
      awayScore,
      status,
      finished,
      minute,
      homeShots,
      awayShots,
      homeShotsOnTarget,
      awayShotsOnTarget,
      possessionHome,
      possessionAway,
      hasStats,
      danger: dangerMetrics,
    });

    return {
      id: fixtureId,
      home: homeTeam,
      away: awayTeam,
      score: `${homeScore}x${awayScore}`,
      time: statusLabel,
      minute,
      isFinished: finished,
      hasStats,
      danger: dangerMetrics,
      stats: {
        homeAttacks: homeShots,
        awayAttacks: awayShots,
        homeShotsOnTarget,
        awayShotsOnTarget,
        homeShotsOffTarget,
        awayShotsOffTarget,
        homeCorners,
        awayCorners,
        possessionHome,
        possessionAway,
      },
    };
  } catch (error) {
    console.log("[API] Erro ao processar fixture", { fixtureId, error: error.message });
    return null;
  }
};

app.get("/api/matches", async (req, res) => {
  try {
    const limitParam = Number.parseInt(req.query.limit, 10);
    const limit = Number.isNaN(limitParam) ? null : Math.max(limitParam, 1);
    const includeFinished = req.query.includeFinished === "true";
    const includeEmptyStats = req.query.includeEmptyStats === "true";

    const fixtureIds = sanitizeFixtureIds(
      req.query.fixtureId
        ? req.query.fixtureId
            .toString()
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : [
            ...(await loadFixtureIdsFromFile()),
            ...(await fetchLiveFixtureIds()),
          ]
    );

    if (!fixtureIds.length) {
      return res.json([]);
    }

    const matches = (
      await Promise.all(fixtureIds.map((fixtureId) => buildMatchFromFixture(fixtureId)))
    )
      .filter(Boolean)
      .filter((match) => includeEmptyStats || match.hasStats)
      .filter((match) => includeFinished || !match.isFinished)
      .sort((a, b) => Number(b.danger?.prob ?? 0) - Number(a.danger?.prob ?? 0));

    const finalMatches = limit ? matches.slice(0, limit) : matches;

    console.log("[API] Resultado consolidado", {
      solicitados: fixtureIds.length,
      retornados: finalMatches.length,
      limite: limit ?? "sem limite",
    });

    res.json(finalMatches);
  } catch (error) {
    console.log("[API] Erro inesperado", error);
    res.status(500).json({ error: "Erro ao buscar jogos" });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => console.log(`Servidor rodando em http://localhost:${PORT}`));
