import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const PRESETS_PATH = fileURLToPath(new URL('../presets/image_presets.json', import.meta.url));
const FRAMING = 'Composition/framing';
const PREPEND_FIELDS = new Set([FRAMING, 'Constraints', 'Avoid']);
const TEXT_PRESETS = new Set([
  'infographic-diagram',
  'productivity-visual',
  'ui-mockup',
  'storyboard',
  'scientific-educational',
]);
const STYLIZED_PRESETS = new Set([
  'stylized-concept',
  'illustration-story',
  'storyboard',
  'logo-brand',
  'scientific-educational',
]);
const LIVE_ACTION_PRESETS = new Set([
  'photorealistic-natural',
  'product-mockup',
  'ads-marketing',
  'historical-scene',
]);
const STYLIZED_FORBIDDEN_FINISH_LOOKS = new Set(['film', 'phone']);
const STYLIZED_SCAN_FIELDS = [
  'Asset type',
  'Primary request',
  'Scene/backdrop',
  'Subject',
  'Style/medium',
  'Composition/framing',
  'Lighting/mood',
  'Color palette',
  'Materials/textures',
  'Constraints',
];
const STYLIZED_MEDIUM_RE =
  /\b((?:2d|3d)\s+(?:animation|animated|comic|illustration|art|concept(?:\s+art)?|background|cel|cartoon|anime|character|stylized|clay|sculpt|render|game|blockout|model|inked|hand[- ]?drawn)|stylized\s+(?:2d|3d|concept|character|render|animation|art|clay|comic|illustration)|clay\s+(?:render|shader|style|figure|sculpt)|claymation|planar[- ]?clay|animated\s+(?:film|character|series|short|scene|style)|(?:inked|hand[- ]?drawn|loose\s+sketch)\s+(?:comic|illustration|sketch|animation|linework)|comic\s+(?:style|panel|illustration|strip|art|background)|storybook\s+illustration|educational\s+illustration|editorial\s+illustration|oil\s+paint(?:ing)?\s+(?:style|illustration|render)|watercolor\s+(?:painting|illustration)|gouache\s+(?:painting|illustration)|ink[- ]?wash\s+(?:painting|illustration)|digital\s+paint(?:ing)?|concept\s+art|cel[- ]?shad(?:ed|ing)|anime|manga|webtoon|cartoon|pixar|ghibli|arcane|spider[- ]?verse|line\s*art|vector\s+(?:art|illustration|icon|graphic|mark)|flat\s+vector[- ]?friendly|pixel[- ]?art|sprite\s+sheet|chibi|low[- ]?poly)\b/i;
const LIVE_ACTION_PHOTO_RE =
  /\b(live[- ]?action|photoreal(?:istic)?|photographic|(?:candid|editorial|product|campaign|studio|documentary|street|portrait|architectural)\s+photo(?:graphy)?|real\s+(?:person|human)|commercial\s+finish|shot\s+on\s+kodak|shot\s+on\s+a?\s*smartphone)\b/i;
const OPTICAL_CAMERA_RE =
  /\b(?:(?:14|16|18|20|24|28|35|40|50|65|70|75|85|90|100|105|135|180|200|400)\s*mm\b(?:\s*(?:prime|macro|telephoto|wide[- ]?angle|anamorphic|portrait|architectural|cinema)?\s*lens)?|f\/\d+(?:\.\d+)?|(?:prime|macro|telephoto|wide[- ]?angle|architectural|anamorphic|portrait|camera)\s+lens\b|lens\s+(?:look|lock)\b|eyes\s+(?:directly\s+)?to\s+(?:the\s+)?lens\b|\d{2,3}\s*(?:\u00b0|deg(?:rees?)?)\s*fov\b|180[- ]?degree\s+shutter|1\/\d{2,4}\s*s(?:ec)?\s+shutter|[2-7]\d{3}K\b|ISO\s*\d{2,5}\b|(?:DSLR|mirrorless|ARRI\s+Alexa|RED\s+V[- ]?Raptor|Sony\s+FX[369]|Kodak\s+(?:Portra|Vision\s*3)|Fuji\s+Pro\s*400H|Cinestill\s*800T|(?:(?:16|35)\s*mm\s+)?film\s+grain|sensor\s+grain|shot\s+on\s+(?:iPhone|a?\s*smartphone|35mm|film|Kodak))\b)/gi;
const BARE_MM_RE = /^\d+\s*mm$/i;
const NEGATION_HEAD_RE = /\b(?:no|not|without|never|avoid|avoiding|forbid|zero|free\s+of)\b/i;
const NEGATION_BREAK_RE = /\b(?:but|however|except|instead|add|adding|use|using|keep|keeping|with|shot\s+on)\b/i;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function isNegatedAt(text, index) {
  const win = text.slice(Math.max(0, index - 96), index);
  const cut = Math.max(
    win.lastIndexOf('.'),
    win.lastIndexOf(';'),
    win.lastIndexOf('!'),
    win.lastIndexOf('?'),
    win.lastIndexOf('\n'),
  );
  const clause = win.slice(cut + 1);
  const m = NEGATION_HEAD_RE.exec(clause);
  if (!m) return false;
  return !NEGATION_BREAK_RE.test(clause.slice(m.index + m[0].length));
}

function hasNonNegatedMatch(text, re) {
  const s = String(text || '');
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (const m of s.matchAll(g)) {
    if (isNegatedAt(s, m.index)) continue;
    return true;
  }
  return false;
}

function findNonNegatedOptics(text, { allowBareMm = true } = {}) {
  const s = String(text || '');
  const hits = [];
  for (const m of s.matchAll(OPTICAL_CAMERA_RE)) {
    if (isNegatedAt(s, m.index)) continue;
    const tok = m[0].trim();
    if (!allowBareMm && BARE_MM_RE.test(tok)) continue;
    if (!hits.includes(tok)) hits.push(tok);
  }
  return hits;
}

let cachedPresets = null;

export function loadPresets() {
  if (!cachedPresets) {
    cachedPresets = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'));
  }
  return cachedPresets;
}

export function parseLooks(looks) {
  const raw = Array.isArray(looks) ? looks : (looks ? [looks] : []);
  return raw
    .flatMap((entry) => String(entry).split(','))
    .map((s) => s.trim().replace(/^\/+/, ''))
    .filter(Boolean);
}

function normalizeSets(sets) {
  if (!sets) return [];
  if (Array.isArray(sets)) return sets.map(String);
  if (typeof sets === 'object') {
    return Object.entries(sets).map(([k, v]) => `${k}=${v}`);
  }
  return [String(sets)];
}

export function validateName(name) {
  if (name == null || name === '') return null;
  const s = String(name);
  if (!SAFE_NAME_RE.test(s) || s.includes('..') || WIN_RESERVED_RE.test(s)) {
    return {
      msg: `invalid name ${JSON.stringify(s)}: must match [A-Za-z0-9][A-Za-z0-9._-]{0,127} (no .. or reserved device names)`,
      fix: 'pass a plain filename stem (e.g. hero-still) and choose the directory via out',
    };
  }
  return null;
}

export function slugifyName(request, preset) {
  const slug = String(request || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
  return slug || preset;
}

export function buildPrompt({ preset, request, looks = [], words = null, refs = [], sets = [], kindFilter = null }) {
  const data = loadPresets();
  const all = data.presets;
  const groups = data.looks;
  const order = data.schema_order;
  const errs = [];

  if (!preset || !all[preset]) {
    const names = Object.keys(all).filter((k) => !kindFilter || all[k].kind === kindFilter);
    return {
      spec: null,
      aspect: null,
      kind: null,
      errors: [{ msg: `unknown preset ${preset || '(empty)'}`, fix: `one of: ${names.join(', ')}` }],
    };
  }

  const pr = all[preset];
  if (kindFilter && pr.kind !== kindFilter) {
    const otherTool = pr.kind === 'edit' ? 'codex_image_edit' : 'codex_image_generate';
    return {
      spec: null,
      aspect: null,
      kind: pr.kind,
      errors: [{ msg: `preset ${preset} is a '${pr.kind}' preset`, fix: `use ${otherTool} for ${preset}` }],
    };
  }

  if (!request || !String(request).trim()) {
    return {
      spec: null,
      aspect: null,
      kind: pr.kind,
      errors: [{ msg: 'missing the request text', fix: 'pass a concise request describing the subject, action, and setting' }],
    };
  }

  const lines = {
    'Use case': preset,
    'Primary request': String(request).trim(),
    ...(pr.lines || {}),
  };

  let aspect = pr.aspect ?? null;
  const allowedGroups = pr.looks || [];
  const used = new Map();

  for (const lk of parseLooks(looks)) {
    const grp = Object.keys(groups).find((g) => Object.hasOwn(groups[g], lk));
    if (!grp) {
      const allowed = allowedGroups.map((g) => `${g}: ${Object.keys(groups[g]).join(', ')}`);
      errs.push({
        msg: `unknown look ${lk}`,
        fix: allowed.join('; ') || 'this preset takes no looks',
      });
      continue;
    }
    if (!allowedGroups.includes(grp)) {
      errs.push({
        msg: `look ${lk} (${grp}) does not apply to ${preset}`,
        fix: `allowed groups: ${allowedGroups.join(', ') || 'none'}`,
      });
      continue;
    }
    if (STYLIZED_PRESETS.has(preset) && grp === 'finish' && STYLIZED_FORBIDDEN_FINISH_LOOKS.has(lk)) {
      errs.push({
        msg: `look ${lk} (finish) is live-action photography only and does not apply to ${preset}`,
        fix: 'use clean or clay finish, or omit finish for stylized 2D/3D presets',
      });
      continue;
    }
    if (used.has(grp)) {
      errs.push({
        msg: `looks ${used.get(grp)} and ${lk} are both '${grp}'`,
        fix: `keep one ${grp} look`,
      });
      continue;
    }
    used.set(grp, lk);
    const lookDef = groups[grp][lk];
    if (Object.hasOwn(lookDef, 'aspect')) {
      aspect = lookDef.aspect ?? null;
    }
    for (const [k, v] of Object.entries(lookDef.lines || {})) {
      lines[k] = lines[k] && PREPEND_FIELDS.has(k) ? `${v}; ${lines[k]}` : v;
    }
  }

  for (const kv of normalizeSets(sets)) {
    const idx = kv.indexOf('=');
    if (idx < 0) {
      errs.push({ msg: `set ${kv}: want Field=value`, fix: "e.g. Subject='a red mug'" });
      continue;
    }
    const want = kv.slice(0, idx).trim().toLowerCase();
    const val = kv.slice(idx + 1).trim();
    const exact = want ? order.find((f) => f.toLowerCase() === want) : null;
    const matches = exact ? [exact] : (want ? order.filter((f) => f.toLowerCase().startsWith(want)) : []);
    if (matches.length === 0) {
      errs.push({ msg: `set ${kv}: unknown field`, fix: order.join(', ') });
      continue;
    }
    if (matches.length > 1) {
      errs.push({ msg: `set ${kv}: ambiguous field prefix (matches: ${matches.join(', ')})`, fix: 'specify a longer unique field prefix' });
      continue;
    }
    lines[matches[0]] = val;
  }

  const stripSemi = (s) => s.replace(/^[; ]+/, '');

  if (words && String(words).trim()) {
    lines['Text (verbatim)'] = `"${String(words)}"`;
  } else if (!lines['Text (verbatim)'] && pr.kind === 'generate' && !TEXT_PRESETS.has(preset)) {
    lines.Constraints = stripSemi(`${lines.Constraints || ''}; no text in the image`);
  }

  if (pr.kind === 'edit') {
    const need = pr.min_refs ?? 1;
    if (refs.length < need) {
      errs.push({
        msg: `${preset} edits an image: needs at least ${need} ref image(s)`,
        fix: 'pass local file path(s) via --ref / refs (Image 1 = edit target)',
      });
    }
  }

  if (refs.length > 0 && !lines['Input images']) {
    const roles = refs.map((_, i) => `Image ${i + 1}: ${pr.kind === 'edit' && i === 0 ? 'edit target' : 'reference'}`);
    lines['Input images'] = roles.join('; ');
  }

  if (aspect && pr.kind === 'generate') {
    lines[FRAMING] = stripSemi(`${lines[FRAMING] || ''}; aspect ratio ${aspect}`);
  }

  const positiveBody = STYLIZED_SCAN_FIELDS.map((k) => lines[k] || '').filter(Boolean).join('\n');
  const styleField = lines['Style/medium'] || '';
  const liveActionPresetExplicitStylized =
    LIVE_ACTION_PRESETS.has(preset) &&
    (used.get('finish') === 'clay' ||
      (hasNonNegatedMatch(styleField, STYLIZED_MEDIUM_RE) && !hasNonNegatedMatch(styleField, LIVE_ACTION_PHOTO_RE)));
  const isStylizedPrompt =
    STYLIZED_PRESETS.has(preset) ||
    liveActionPresetExplicitStylized ||
    (!LIVE_ACTION_PRESETS.has(preset) &&
      hasNonNegatedMatch(positiveBody, STYLIZED_MEDIUM_RE) &&
      !hasNonNegatedMatch(positiveBody, LIVE_ACTION_PHOTO_RE));
  if (isStylizedPrompt) {
    const opticalHits = findNonNegatedOptics(positiveBody, { allowBareMm: preset !== 'scientific-educational' });
    if (opticalHits.length > 0) {
      errs.push({
        msg: `stylized 2D/3D prompt includes live-action camera optics (${opticalHits.join(', ')})`,
        fix: 'remove camera/photography specs (mm, f-stop, Kelvin WB, shutter, ISO, film stock, eyes-to-lens) and direct framing via shot scale, angle, perspective, and craft medium only',
      });
    }
  }

  const spec = order
    .filter((k) => lines[k])
    .map((k) => `${k}: ${lines[k]}`)
    .join('\n');

  return { spec, aspect, kind: pr.kind, errors: errs };
}

export function listPresets() {
  const data = loadPresets();
  const presets = {};
  const lines = [];
  for (const [k, v] of Object.entries(data.presets)) {
    presets[k] = {
      label: v.label,
      kind: v.kind,
      aspect: v.aspect ?? null,
      looks: v.looks || [],
      ...(v.min_refs ? { min_refs: v.min_refs } : {}),
      ...(v.need ? { need: v.need } : {}),
      tip: v.tip,
    };
    const asp = v.aspect ? `, ${v.aspect}` : '';
    const lk = v.looks?.length ? v.looks.join(', ') : '-';
    lines.push(`${k.padEnd(24)} ${v.label} (${v.kind}${asp}) looks: ${lk}`);
  }

  const looks = {};
  const lookLines = [];
  for (const [g, d] of Object.entries(data.looks)) {
    looks[g] = {};
    const parts = [];
    for (const [k, v] of Object.entries(d)) {
      looks[g][k] = v.label;
      parts.push(`${k} (${v.label})`);
    }
    lookLines.push(`look ${g}: ${parts.join(', ')}`);
  }

  return {
    ok: true,
    presets,
    looks,
    schema_order: data.schema_order,
    summary: `${lines.join('\n')}\n${lookLines.join('\n')}`,
    next: 'codex-image <preset> "<request>" --look 50mm,ads [--words "..."] [--ref img.png] [--n 2] [--dry]',
  };
}
