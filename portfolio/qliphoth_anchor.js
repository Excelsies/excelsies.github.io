// Anchoring (overlays, Daemon's ruling P1 on SIGIL-166): a floating element is
// placed next to its trigger from measured rects, after each patch, flipping to
// the opposite side when the requested side overflows the viewport and the
// opposite side fits. It is Qliphoth's own placement, not floating-ui's.

const SIDES = ['top', 'right', 'bottom', 'left'];
const ALIGNS = ['start', 'center', 'end'];
const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };

// Where the floating rect `f` goes for trigger rect `t` on `side` with `align`,
// `offset` px away. Viewport coordinates (getBoundingClientRect's).
function place(t, f, side, align, offset) {
    const vertical = side === 'top' || side === 'bottom';
    let x, y;
    if (side === 'bottom') y = t.bottom + offset;
    else if (side === 'top') y = t.top - f.height - offset;
    else if (side === 'right') x = t.right + offset;
    else x = t.left - f.width - offset;
    if (vertical) {
        x = align === 'start' ? t.left : align === 'end' ? t.right - f.width : t.left + (t.width - f.width) / 2;
    } else {
        y = align === 'start' ? t.top : align === 'end' ? t.bottom - f.height : t.top + (t.height - f.height) / 2;
    }
    return { x, y };
}

// Whether `p` puts the floating rect outside the viewport along `side`'s axis.
function overflows(p, f, side, view) {
    if (side === 'bottom') return p.y + f.height > view.height;
    if (side === 'top') return p.y < 0;
    if (side === 'right') return p.x + f.width > view.width;
    return p.x < 0;
}

// The placement: the requested side, or its opposite when only the opposite fits.
export function computePlacement(t, f, view, side, align, offset) {
    if (!SIDES.includes(side)) throw new Error(`sigil runtime: qliphoth_anchor: side ${JSON.stringify(side)} is not one of ${SIDES.join(', ')}`);
    if (!ALIGNS.includes(align)) throw new Error(`sigil runtime: qliphoth_anchor: align ${JSON.stringify(align)} is not one of ${ALIGNS.join(', ')}`);
    const want = place(t, f, side, align, offset);
    if (overflows(want, f, side, view)) {
        const other = OPPOSITE[side];
        const flipped = place(t, f, other, align, offset);
        if (!overflows(flipped, f, other, view)) return { ...flipped, side: other, align };
    }
    return { ...want, side, align };
}

// qliphoth_anchor(floating_id, trigger, side, align, offset): position the
// element with id `floating_id` next to the ONE element `trigger` (a CSS
// selector) matches. A missing floating element, or a selector matching no
// element or more than one, is an error naming the selector, never a popover
// left where it fell or placed by whichever match came first.
export function qliphothAnchor(floatingId, trigger, side, align, offset) {
    const floating = document.getElementById(floatingId);
    if (!floating) throw new Error(`sigil runtime: qliphoth_anchor: no element #${floatingId} to position`);
    let matches;
    try { matches = document.querySelectorAll(trigger); } catch (e) { throw new Error(`sigil runtime: qliphoth_anchor: ${JSON.stringify(trigger)} is not a selector: ${e.message}`); }
    if (matches.length !== 1) {
        throw new Error(`sigil runtime: qliphoth_anchor: the trigger of #${floatingId}, ${trigger}, must match exactly one element; it matches ${matches.length}`);
    }
    const anchor = matches[0];
    const view = { width: window.innerWidth, height: window.innerHeight };
    const p = computePlacement(anchor.getBoundingClientRect(), floating.getBoundingClientRect(), view, side, align, Number(offset));
    floating.style.position = 'fixed';
    floating.style.left = `${Math.round(p.x)}px`;
    floating.style.top = `${Math.round(p.y)}px`;
    floating.setAttribute('data-side', p.side);
    floating.setAttribute('data-align', p.align);
}
