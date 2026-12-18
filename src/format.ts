// Pure formatting helpers. No vscode import, so the self-check can require them.

import { BlameInfo } from './git';

const TIME_UNITS: readonly [number, string][] = [
    [60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']
];

export function timeAgo(unixSeconds: number): string {
    const s = Math.floor(Date.now() / 1000) - unixSeconds;
    if (s < 60) { return 'just now'; }
    let value = Math.floor(s / 60);
    let name = 'minute';
    for (let i = 0; i < TIME_UNITS.length; i++) {
        const [div, unit] = TIME_UNITS[i];
        name = unit;
        if (value < div) { break; }
        value = Math.floor(value / div);
    }
    return `${value} ${name}${value === 1 ? '' : 's'} ago`;
}

const NBSP = '\u00a0';

/** Pad to `width` with non-breaking spaces; plain spaces collapse in decorations. */
function pad(text: string, width: number): string {
    const clipped = text.length > width ? `${text.substring(0, width - 1)}…` : text;
    return clipped + NBSP.repeat(width - clipped.length);
}

function isoDate(unixSeconds: number): string {
    return new Date(unixSeconds * 1000).toISOString().substring(0, 10);
}

const UNCOMMITTED_COL = NBSP + pad('You', 14) + pad('uncommitted', 11) + NBSP;

/**
 * One fixed-width blame column (author + date), so the code after it stays
 * aligned. Padded on both sides because blameHeat tints the column's
 * background, and text flush against the edge of that band looks cramped.
 */
export function annotationText(blame: BlameInfo): string {
    if (blame.isUncommitted) { return UNCOMMITTED_COL; }
    return NBSP + pad(blame.author, 14) + pad(isoDate(blame.date), 11) + NBSP;
}

type Rgb = readonly [number, number, number];

/**
 * The age ramp, JetBrains' scheme: the newest commit in the file is green, the
 * oldest a muted mauve, and the middle passes through a neutral slate so the
 * two ends read as opposites rather than as one muddy gradient.
 */
const NEWEST: Rgb = [61, 122, 51];
const MIDDLE: Rgb = [95, 99, 110];
const OLDEST: Rgb = [122, 74, 96];

/**
 * The band is a tint rather than a solid colour, so it composites over
 * whatever the editor background is and works on light and dark themes alike.
 * The annotation text keeps the theme's own colour on top of it.
 */
const BAND_ALPHA = 0.35;

function mixRgba(from: Rgb, to: Rgb, t: number): string {
    const r = Math.round(from[0] + (to[0] - from[0]) * t);
    const g = Math.round(from[1] + (to[1] - from[1]) * t);
    const b = Math.round(from[2] + (to[2] - from[2]) * t);
    return `rgba(${r}, ${g}, ${b}, ${BAND_ALPHA})`;
}

/**
 * A background band per line, coloured by how recent that line's commit is, so
 * recency reads at a glance and consecutive lines from one commit form a block.
 * `undefined` marks an uncommitted line, which the caller paints itself.
 *
 * Commits are ranked against the others *in this file*, not by absolute age.
 * An old file would otherwise annotate as one flat wash, and the point of the
 * shading is to separate the commits you are actually looking at.
 */
export function blameHeat(blames: (BlameInfo | undefined)[]): (string | undefined)[] {
    const dateOf = new Map<string, number>();
    for (let i = 0; i < blames.length; i++) {
        const b = blames[i];
        if (b && !b.isUncommitted && !dateOf.has(b.hash)) {
            dateOf.set(b.hash, b.date);
        }
    }

    const sorted = [...dateOf.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    // One distinct commit is the newest one, so it should not come out grey.
    const oldest = Math.max(sorted.length - 1, 1);

    // Precompute one rgba string per unique commit hash instead of per line.
    const colorOf = new Map<string, string>();
    for (let i = 0; i < sorted.length; i++) {
        const age = i / oldest;
        colorOf.set(
            sorted[i][0],
            age <= 0.5 ? mixRgba(NEWEST, MIDDLE, age * 2) : mixRgba(MIDDLE, OLDEST, (age - 0.5) * 2)
        );
    }

    const out = new Array<string | undefined>(blames.length);
    for (let i = 0; i < blames.length; i++) {
        const b = blames[i];
        out[i] = (!b || b.isUncommitted) ? undefined : colorOf.get(b.hash);
    }
    return out;
}

/**
 * Clean a commit message edited in a multi-line buffer: strips `#` comments,
 * trims outer whitespace, and ensures a blank line separates line 1 (subject)
 * from lines 2+ (body) so Git's `%s`/`%b` never collapses newlines into spaces.
 */
export function normalizeCommitMessage(raw: string): string {
    const cleaned = raw
        .split(/\r?\n/)
        .filter(line => !line.startsWith('#'))
        .join('\n')
        .trim();
    if (!cleaned) { return ''; }
    const lines = cleaned.split('\n');
    if (lines.length > 1 && lines[1].trim() !== '') {
        return `${lines[0].trimEnd()}\n\n${lines.slice(1).join('\n')}`;
    }
    return cleaned;
}
