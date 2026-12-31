/** Normalized view of initiative-map and epic-map JSON. Extra fields on valid maps are kept. */

export type MapKind = 'epic-map' | 'initiative-map';

export interface Lane {
  id: string;
  kind: 'slice' | 'merge' | 'track';
  name: string;
  span?: [number, number];
  span_label?: string;
}

export interface PhaseCol {
  phase: number;
  summary: string;
}

export interface CardAction {
  id?: string;
  summary: string;
  driver?: string;
  execution?: string;
}

export interface MapCard {
  id: string;
  title: string;
  lane_id: string;
  phase: number;
  index: number;
  demo_line?: string;
  observable?: string;
  value_statement?: string;
  summary?: string;
  stories?: string[];
  status?: string;
  status_tone?: string;
  execution?: 'INTERACTIVE' | 'DETERMINISTIC';
  actions?: CardAction[];
  epic_map?: string;
  number?: number;
  kind: 'demo' | 'epic';
}

export interface MapEdge {
  from: string;
  to: string;
  label: string;
  intent: string;
}

export interface NormalizedMap {
  kind: MapKind;
  template: string;
  version: number;
  title: string;
  subtitle: string;
  kicker: string;
  banner?: string;
  lanes: Lane[];
  phases: PhaseCol[];
  cards: MapCard[];
  edges: MapEdge[];
  source: unknown;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** The skill calls these USER_FACING and SYSTEM since its v0.7.0, and reads the earlier names as the same. */
function executionOf(action: Record<string, unknown>): string | undefined {
  const said = str(action.execution);
  return ({ USER_FACING: 'INTERACTIVE', SYSTEM: 'DETERMINISTIC' } as Record<string, string>)[said] ?? (said || undefined);
}

function demoExecution(demo: Record<string, unknown>): 'INTERACTIVE' | 'DETERMINISTIC' {
  const actions = Array.isArray(demo.actions) ? demo.actions : [];
  if (!actions.length) return 'INTERACTIVE';
  for (const a of actions) {
    if (!isObj(a) || executionOf(a) !== 'DETERMINISTIC') return 'INTERACTIVE';
  }
  return 'DETERMINISTIC';
}

export function detectKind(data: unknown): MapKind {
  if (!isObj(data)) throw new Error('map JSON must be an object');
  if (data.kind === 'epic-map') return 'epic-map';
  if (data.kind === 'initiative-map') return 'initiative-map';
  throw new Error('map kind must be epic-map or initiative-map');
}

export function normalizeMap(data: unknown): NormalizedMap {
  const kind = detectKind(data);
  if (!isObj(data)) throw new Error('map JSON must be an object');
  return kind === 'epic-map' ? normalizeEpic(data) : normalizeInitiative(data);
}

function normalizeEpic(data: Record<string, unknown>): NormalizedMap {
  const epic = isObj(data.epic) ? data.epic : {};
  const lanesIn = Array.isArray(data.lanes) ? data.lanes : [];
  const phasesIn = Array.isArray(data.phases) ? data.phases : [];
  const demosIn = Array.isArray(data.demos) ? data.demos : [];
  const edgesIn = Array.isArray(data.edges) ? data.edges : [];
  if (!lanesIn.length || !phasesIn.length || !demosIn.length) {
    throw new Error('epic map needs lanes, phases and demos');
  }
  const lanes: Lane[] = lanesIn.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`lanes[${i}] must be an object`);
    const kind = raw.kind === 'merge' ? 'merge' : 'slice';
    const span = Array.isArray(raw.span) && raw.span.length === 2
      ? [num(raw.span[0], 1), num(raw.span[1], 1)] as [number, number]
      : undefined;
    return {
      id: str(raw.id, `lane-${i + 1}`),
      kind,
      name: str(raw.name, str(raw.id, `Slice ${i + 1}`)),
      span,
      span_label: str(raw.span_label) || undefined,
    };
  });
  const phases: PhaseCol[] = phasesIn
    .map((raw, i) => {
      if (!isObj(raw)) throw new Error(`phases[${i}] must be an object`);
      return { phase: num(raw.phase, i + 1), summary: str(raw.working) };
    })
    .sort((a, b) => a.phase - b.phase);
  const cards: MapCard[] = demosIn.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`demos[${i}] must be an object`);
    const actions = Array.isArray(raw.actions)
      ? raw.actions.filter(isObj).map((a) => ({
          id: str(a.id) || undefined,
          summary: str(a.summary),
          driver: str(a.driver) || undefined,
          execution: executionOf(a),
        }))
      : [];
    return {
      id: str(raw.id, `demo-${i + 1}`),
      title: str(raw.name, str(raw.id)),
      lane_id: str(raw.lane_id),
      phase: num(raw.phase, 1),
      index: num(raw.demo, i + 1),
      demo_line: str(raw.demo_line) || undefined,
      observable: str(raw.observable) || undefined,
      value_statement: str(raw.value_statement) || undefined,
      stories: Array.isArray(raw.stories) ? raw.stories.map((s) => String(s)) : undefined,
      status: str(raw.status) || undefined,
      status_tone: str(raw.status_tone) || undefined,
      execution: demoExecution(raw),
      actions,
      kind: 'demo' as const,
    };
  });
  const edges: MapEdge[] = edgesIn.filter(isObj).map((e) => ({
    from: str(e.from),
    to: str(e.to),
    label: str(e.label),
    intent: str(e.intent),
  }));
  const number = typeof epic.number === 'number' ? ` (#${epic.number})` : '';
  return {
    kind: 'epic-map',
    template: str(data.template, 'epic-map'),
    version: num(data.version, 1),
    title: `${str(epic.title, 'Epic map')}${number}`,
    subtitle: str(epic.outcome),
    kicker: 'Epic map',
    lanes,
    phases,
    cards,
    edges,
    source: data,
  };
}

function normalizeInitiative(data: Record<string, unknown>): NormalizedMap {
  const initiative = isObj(data.initiative) ? data.initiative : {};
  const tracksIn = Array.isArray(data.tracks) ? data.tracks : [];
  const layersIn = Array.isArray(data.layers) ? data.layers : [];
  const epicsIn = Array.isArray(data.epics) ? data.epics : [];
  const edgesIn = Array.isArray(data.edges) ? data.edges : [];
  if (!tracksIn.length || !layersIn.length || !epicsIn.length) {
    throw new Error('initiative map needs tracks, layers and epics');
  }
  const lanes: Lane[] = tracksIn.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`tracks[${i}] must be an object`);
    const kind = raw.kind === 'merge' ? 'merge' : 'track';
    const span = Array.isArray(raw.span) && raw.span.length === 2
      ? [num(raw.span[0], 1), num(raw.span[1], 1)] as [number, number]
      : undefined;
    return {
      id: str(raw.id, `lane-${i + 1}`),
      kind,
      name: str(raw.name, str(raw.id)),
      span,
    };
  });
  const phases: PhaseCol[] = layersIn
    .map((raw, i) => {
      if (!isObj(raw)) throw new Error(`layers[${i}] must be an object`);
      const layer = num(raw.layer, i + 1);
      const summary = str(raw.summary).replace(new RegExp(`^Layer\\s+${layer}\\s*:\\s*`, 'i'), `Phase ${layer}: `);
      return { phase: layer, summary };
    })
    .sort((a, b) => a.phase - b.phase);
  const cards: MapCard[] = epicsIn.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`epics[${i}] must be an object`);
    return {
      id: str(raw.id, `epic-${i + 1}`),
      title: str(raw.title, str(raw.id)),
      lane_id: str(raw.track_id),
      phase: num(raw.layer, 1),
      index: i + 1,
      summary: str(raw.summary) || undefined,
      stories: Array.isArray(raw.child_issues) ? raw.child_issues.map((s) => String(s)) : undefined,
      status: str(raw.approval_state) || undefined,
      epic_map: str(raw.epic_map) || undefined,
      number: typeof raw.number === 'number' ? raw.number : undefined,
      kind: 'epic' as const,
    };
  });
  const edges: MapEdge[] = edgesIn.filter(isObj).map((e) => ({
    from: str(e.from),
    to: str(e.to),
    label: str(e.label),
    intent: str(e.intent),
  }));
  return {
    kind: 'initiative-map',
    template: str(data.template, 'initiative-map-v1'),
    version: num(data.version, 1),
    title: str(initiative.title, 'Initiative map'),
    subtitle: str(initiative.summary),
    kicker: 'Initiative map',
    banner: 'Informational only. No approval gate.',
    lanes,
    phases,
    cards,
    edges,
    source: data,
  };
}
