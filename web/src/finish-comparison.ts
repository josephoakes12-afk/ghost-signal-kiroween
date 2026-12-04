import { boardChartModel } from './board-chart.js';
import type { ResultDistribution, StationBoard, StationResult } from './community-client.js';
import { formatElapsed } from './play-status.js';
import { histogramLayout } from './result-presentation.js';
import { renderPlayerAvatar } from './themed-player-avatar.js';

interface Score {
  displayName: string;
  elapsedSeconds: number;
  mistakes: number;
  hintUsed: boolean;
  imported?: true;
  savedOnly?: boolean;
  isYou?: boolean;
}

export interface ComparisonInput {
  surface: 'results' | 'leaderboard';
  result: StationResult | null;
  board?: StationBoard | null;
  displayName?: string | null;
}

type Comparison =
  | { kind: 'empty' }
  | { kind: 'solo'; player: Score; note: string }
  | { kind: 'strip'; players: Score[]; note: string }
  | { kind: 'distribution'; player?: Score; distribution: ResultDistribution; title: string; count: string };

function mistakeCount(count: number): string {
  return `${count} ${count === 1 ? 'mistake' : 'mistakes'}`;
}

function distributionTitle(mistakes: number): string {
  return mistakes === 0 ? 'Mistake-free finishes' : `Finishes with ${mistakeCount(mistakes)}`;
}

function strip(players: Score[]): Comparison {
  const ordered = [...players].sort((a, b) => a.elapsedSeconds - b.elapsedSeconds || Number(!!b.isYou) - Number(!!a.isYou));
  let note = '';
  if (ordered.length === 2 && ordered[0].mistakes === ordered[1].mistakes) {
    const gap = ordered[1].elapsedSeconds - ordered[0].elapsedSeconds;
    note = gap === 0 ? 'Same finish time' : gap < 60 ? `${gap} ${gap === 1 ? 'second' : 'seconds'} apart` : `${formatElapsed(gap)} apart`;
  }
  return { kind: 'strip', players: ordered, note };
}

/** Use exact disclosed rows for dots. Aggregated bins cannot supply names or individual times. */
export function finishComparisonModel({ surface, board, result, displayName }: ComparisonInput): Comparison {
  const publicBoard = surface === 'leaderboard' ? board : null;
  const compatible = !publicBoard || !result || (publicBoard.puzzleId === result.puzzleId && publicBoard.ranking === result.ranking);
  const solved = compatible && result?.result.status === 'solved' ? result.result : null;
  if (solved && !publicBoard?.entries.length) {
    const me: Score = { displayName: displayName || publicBoard?.yourEntry?.displayName || 'You', isYou: true,
      elapsedSeconds: solved.elapsedSeconds, mistakes: solved.mistakes, hintUsed: solved.hintUsed, imported: solved.ranking.imported,
      savedOnly: solved.comparison === null && !solved.ranking.eligible };
    const comparison = solved.comparison;
    const distribution = comparison?.distribution;
    if (comparison?.peers?.length && comparison.population <= 4 && comparison.peers.length === comparison.population) {
      return strip([me, ...comparison.peers]);
    }
    if (!comparison || !distribution?.population) {
      let note = '';
      if (comparison && comparison.population === 0 && solved.ranking.published) note = 'First on the board';
      else if (comparison && comparison.population > 0) note = `No other ranked finishes with ${mistakeCount(me.mistakes)}`;
      return { kind: 'solo', player: me, note };
    }
    const count = distribution.population;
    return { kind: 'distribution', player: me, distribution, title: distributionTitle(me.mistakes),
      count: `${count} other ranked ${count === 1 ? 'player' : 'players'}` };
  }
  if (!publicBoard?.entries.length) return { kind: 'empty' };
  const entries = publicBoard.entries;
  if (publicBoard.totalEntries === 1 && entries.length === 1) return { kind: 'solo', player: entries[0], note: 'First on the board' };
  if (publicBoard.totalEntries <= 5 && publicBoard.totalEntries === entries.length) return strip(entries);
  const aggregate = boardChartModel(publicBoard, null);
  if (!aggregate) return { kind: 'empty' };
  const mistakes = entries[0].mistakes;
  return { kind: 'distribution',
    player: entries.find(entry => entry.isYou),
    distribution: aggregate.distribution,
    title: entries.every(entry => entry.mistakes === mistakes) ? distributionTitle(mistakes) : 'Finish times',
    count: publicBoard.totalEntries > entries.length ? `${entries.length} of ${publicBoard.totalEntries} ranked players shown` : `${entries.length} ranked players` };
}

const NS = 'http://www.w3.org/2000/svg';
function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function svg<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K, attributes: Record<string, string | number>, text?: string): SVGElementTagNameMap[K] {
  const el = doc.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value));
  if (text !== undefined) el.textContent = text;
  return el;
}

function lives(doc: Document, mistakes: number): HTMLElement {
  const el = element(doc, 'span', 'fc-lives');
  el.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 5; i++) el.append(element(doc, 'i', i < 5 - mistakes ? 'fc-life' : 'fc-life spent'));
  return el;
}

function avatar(doc: Document, score: Score): HTMLElement {
  const host = element(doc, 'span', 'fc-avatar');
  renderPlayerAvatar(host, score.displayName, { size: 52 });
  return host;
}

function performance(doc: Document, score: Score, solo: boolean): HTMLElement {
  const box = element(doc, 'div', 'fc-performance');
  if (solo && !score.isYou) box.append(avatar(doc, score));
  if (solo && score.isYou) {
    const pulse = svg(doc, 'svg', { class: 'fc-pulse', viewBox: '0 0 112 16', 'aria-hidden': 'true' });
    pulse.append(svg(doc, 'path', { d: 'M1 8h37l3-2 3 4 3-7 4 10 4-12 4 14 4-9 3 4 3-2h42' }));
    box.append(pulse);
  }
  const label = score.isYou ? (score.imported || score.savedOnly ? 'Your saved time' : 'Your time') : score.displayName;
  const time = element(doc, 'time', 'fc-time', formatElapsed(score.elapsedSeconds));
  time.dateTime = `PT${score.elapsedSeconds}S`;
  box.append(element(doc, 'p', 'fc-label', label), time, lives(doc, score.mistakes),
    element(doc, 'p', 'fc-detail', mistakeCount(score.mistakes) + ' · ' + (score.hintUsed ? 'Letter hint used' : 'No letter hint')));
  return box;
}

/** Labels stay on equal-width columns; fine leaders connect them to true times, including ties. */
export function finishStripPositions(players: Pick<Score, 'elapsedSeconds'>[]): number[] {
  const times = players.map(player => player.elapsedSeconds);
  const start = Math.min(...times), span = Math.max(...times) - start;
  const inset = 50 / players.length;
  return times.map(time => span === 0 ? 50 : inset + (time - start) / span * (100 - 2 * inset));
}

function renderStrip(doc: Document, players: Score[]): HTMLElement {
  const area = element(doc, 'div', 'fc-strip');
  area.setAttribute('data-count', String(players.length));
  const matching = players.every(player => player.mistakes === players[0].mistakes);
  const heading = `${players.length} finishes${matching ? ' · ' + mistakeCount(players[0].mistakes) + ' each' : ''}`;
  area.append(element(doc, 'p', 'fc-strip-title', heading));
  const list = element(doc, 'ul', 'fc-players');
  const positions = finishStripPositions(players);
  const track = svg(doc, 'svg', { class: 'fc-dial', viewBox: '0 0 100 16', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  track.append(svg(doc, 'path', { class: 'fc-axis', d: 'M0 12H100' }));
  players.forEach((player, i) => {
    const position = positions[i];
    const label = (i + .5) * 100 / players.length;
    const tile = element(doc, 'li', 'fc-player');
    if (player.isYou) tile.setAttribute('data-you', 'true');
    tile.append(element(doc, 'span', 'fc-name', player.isYou ? 'You' : player.displayName),
      element(doc, 'span', 'fc-peer-time', formatElapsed(player.elapsedSeconds)));
    if (players.length <= 2 && players.some(score => score.isYou)) {
      const marks = lives(doc, player.mistakes);
      if (!player.isYou) marks.className += ' fc-spacer';
      tile.append(marks);
    }
    tile.append(avatar(doc, player));
    const details = [!matching ? mistakeCount(player.mistakes) : '', player.hintUsed ? 'Letter hint' : '', player.imported ? 'Saved time' : ''].filter(Boolean);
    if (details.length) tile.append(element(doc, 'small', 'fc-peer-detail', details.join(' · ')));
    if (players.length >= 4) {
      const lane = element(doc, 'span', 'fc-row-track'), dot = element(doc, 'i', 'fc-dot');
      lane.setAttribute('aria-hidden','true');
      dot.style.left = position + '%';
      if (player.isYou) dot.setAttribute('data-you','true');
      lane.append(dot); tile.append(lane);
    }
    list.append(tile);
    const own = player.isYou ? ' fc-own' : '';
    track.append(svg(doc, 'path', { class: 'fc-leader' + own, d: `M${label} 1L${position} 12` }));
  });
  area.append(list, track);
  const points = element(doc, 'div', 'fc-points');
  points.setAttribute('aria-hidden','true');
  // Keep the viewer's marker visible if several scores share one time.
  for (const position of new Set(positions)) {
    const dot = element(doc,'i','fc-dot');
    if (players.some((player,i)=>player.isYou && positions[i]===position)) dot.setAttribute('data-you','true');
    dot.style.left = position + '%';
    points.append(dot);
  }
  area.append(points);
  return area;
}

function renderHistogram(doc: Document, model: Extract<Comparison, {kind: 'distribution'}>): HTMLElement {
  const group = element(doc, 'div', 'fc-distribution');
  group.append(element(doc,'p','fc-chart-title',model.title), element(doc,'p','fc-label',model.count));
  const reference = model.player?.elapsedSeconds ?? model.distribution.bins[0]?.fromSeconds ?? 0;
  const layout = histogramLayout(model.distribution, reference, 400, 140);
  if (!layout) return group;
  const plot = svg(doc, 'svg', { viewBox: '0 0 400 140', class:'fc-histogram', role: 'img',
    'aria-label': `${model.title}. ${model.count}. ${layout.bars.filter(bar => bar.height).map(bar => bar.label).join('. ')}.` });
  for (const bar of layout.bars) {
    if (!bar.height) continue;
    const rect = svg(doc, 'rect', { class:'fc-bar', x:bar.x, y:bar.y, width:bar.width, height:bar.height });
    rect.append(svg(doc,'title',{},bar.label)); plot.append(rect);
  }
  const base = layout.baseline;
  plot.append(svg(doc,'path',{class:'fc-axis', d:`M4 ${base}H396`}));
  const ticks = layout.ticks;
  for (const tick of [ticks[0],ticks[ticks.length-1]]) {
    plot.append(svg(doc,'text',{class:'fc-tick',x:tick.x,y:base+18,'text-anchor':tick.anchor},tick.label));
  }
  if (model.player) {
    const x = layout.markerX;
    plot.append(svg(doc,'path',{class:'fc-marker', d:`M${x} ${base-4}l4 4-4 4-4-4Z`}));
    // The label sits above the bars to avoid running into either end tick.
    const labelX = Math.max(16, Math.min(384, x));
    plot.append(svg(doc,'path',{class:'fc-marker-stem',d:`M${x} 24V${base-6}`}),
      svg(doc,'text',{class:'fc-marker-label', x:labelX, y:17, 'text-anchor':'middle'},'You'));
  }
  group.append(plot);
  return group;
}

export function renderFinishComparison(host: HTMLElement, inputs: ComparisonInput): Comparison['kind'] {
  const model = finishComparisonModel(inputs);
  host.className = 'finish-comparison';
  host.setAttribute('data-comparison-kind', model.kind);
  host.hidden = model.kind === 'empty';
  host.replaceChildren();
  if (model.kind === 'empty') return model.kind;
  const doc = host.ownerDocument;
  if (model.kind === 'solo') host.append(performance(doc, model.player, true));
  if (model.kind === 'strip') host.append(renderStrip(doc, model.players));
  if (model.kind === 'distribution') {
    const content = element(doc,'div', 'fc-spread');
    if (model.player) content.append(performance(doc, model.player, false));
    content.append(renderHistogram(doc, model));
    host.append(content);
  } else if (model.note) host.append(element(doc,'p','fc-note',model.note));
  const comparison = inputs.result?.result.comparison;
  if (inputs.surface === 'results' && comparison && comparison.population >= 5 && comparison.percentile !== null) {
    host.append(element(doc,'p','fc-standing',`You beat ${comparison.percentile}% of ${comparison.population} other ranked players.`));
  }
  return model.kind;
}
