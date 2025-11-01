const formatNumber = (value, fallback = "–") => {
  if (value === null || value === undefined) return fallback;
  if (Number.isNaN(Number(value))) return fallback;
  return Number(value);
};

const formatPair = (home, away) => `${formatNumber(home)}/${formatNumber(away)}`;

const formatPossessionPair = (home, away) => {
  const normalize = (value) => {
    if (value === null || value === undefined) return null;
    const clean = parseFloat(value.toString().replace("%", ""));
    if (Number.isNaN(clean)) return null;
    return clean.toFixed(1);
  };
  const h = normalize(home);
  const a = normalize(away);
  if (h === null && a === null) return "–";
  return `${h ?? "–"}/${a ?? "–"}`;
};

const LIMIT = 10;
const REFRESH_INTERVAL = 60_000;

const selectors = {
  tableBody: document.querySelector("#tabela tbody"),
  lastUpdate: document.getElementById("lastUpdate"),
  matchCount: document.getElementById("matchCount"),
  refreshButton: document.getElementById("refreshButton"),
};

const formatTimestamp = (date) =>
  new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);

const classifyDanger = (prob) => {
  const numeric = Number(prob);
  if (Number.isNaN(numeric)) return "very-low";
  if (numeric >= 70) return "very-high";
  if (numeric >= 45) return "high";
  if (numeric >= 25) return "medium";
  if (numeric >= 10) return "low";
  return "very-low";
};

async function carregar() {
  try {
    selectors.refreshButton?.classList.add("pulse");
    const res = await fetch(`/api/matches?limit=${LIMIT}`);
    const jogos = await res.json();

    const tbody = selectors.tableBody;
    tbody.innerHTML = "";

    if (!Array.isArray(jogos) || !jogos.length) {
      const tr = document.createElement("tr");
      tr.innerHTML = '<td colspan="7" class="empty-state">Nenhum jogo elegível no momento.</td>';
      tbody.appendChild(tr);
      selectors.matchCount.textContent = "0 jogos";
      return;
    }

    jogos.forEach((jogo, i) => {
      const tr = document.createElement("tr");
      if (i === 0) tr.classList.add("top");

      const stats = jogo.stats || {};
      const tempo = jogo.minute ? `${jogo.time} (${jogo.minute}')` : jogo.time;
      const danger = jogo.danger || {};
      const prob = Number(danger.prob ?? 0);
      const probSafe = Number.isFinite(prob) ? prob : 0;
      const nivelPressao = classifyDanger(probSafe);
      const probDisplay = `${probSafe.toFixed(0)}%`;
      const label = danger.label || "Muito baixa";
      const rawIndex = Number.isFinite(Number(danger.index)) ? Number(danger.index) : 0;
      const ema = Number.isFinite(Number(danger.ema)) ? Number(danger.ema) : 0;
      const tooltip = `Índice bruto: ${rawIndex.toFixed(2)} • EMA: ${ema.toFixed(2)}`;

      tr.innerHTML = `
        <td data-label="Partida"><strong>${jogo.home}</strong><span class="stat"> x ${jogo.away}</span></td>
        <td data-label="Placar"><strong>${jogo.score}</strong></td>
        <td data-label="Tempo">${tempo}</td>
        <td data-label="Pressão">
          <span class="badge-index" data-level="${nivelPressao}" title="${tooltip}">${probDisplay}</span>
          <span class="stat">${label}</span>
        </td>
        <td data-label="Ataques"><strong>${formatPair(stats.homeAttacks, stats.awayAttacks)}</strong></td>
        <td data-label="Chutes no Alvo"><strong>${formatPair(stats.homeShotsOnTarget, stats.awayShotsOnTarget)}</strong></td>
        <td data-label="Posse"><strong>${formatPossessionPair(stats.possessionHome, stats.possessionAway)}</strong></td>
      `;
      tbody.appendChild(tr);
    });

    const count = jogos.length;
    selectors.matchCount.textContent = `${count} ${count === 1 ? "jogo" : "jogos"}`;
  } catch (error) {
    const tbody = selectors.tableBody;
    tbody.innerHTML = "";
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="7" class="empty-state">Erro ao carregar partidas: ${error.message}</td>`;
    tbody.appendChild(tr);
    selectors.matchCount.textContent = "–";
  } finally {
    selectors.refreshButton?.classList.remove("pulse");
    selectors.lastUpdate.textContent = `Atualizado às ${formatTimestamp(new Date())}`;
    selectors.lastUpdate.classList.add("sparkle");
  }
}

selectors.refreshButton?.addEventListener("click", () => carregar());

document.getElementById("currentYear").textContent = new Date().getFullYear();

carregar();
setInterval(carregar, REFRESH_INTERVAL);