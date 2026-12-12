// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The focus trap, and the one tabbable rule (SIGIL-865;
// docs/specs/A11Y-HOST-SPEC.md §3.0, §3 C1/C2, §4). Its own module because
// qliphoth_host.js names the container (its exactly-one rule) and this module
// does the rest; qliphoth_host.js calls in, nothing here calls out.
//
// A trap must be the host's: a keydown message reaches a component after the
// browser has moved focus, and Payload·Key carries neither Shift nor a way to
// cancel, so a trap built from messages would let focus escape for one Tab.
// Here the trap's listeners run inside the DOM event, and deliver no message.

// Tabbable (§3.0): tabIndex 0 or more (natively focusable, or tabindex >= 0);
// not disabled; not <input type=hidden>; and neither it nor an ancestor up to
// the container is hidden, inert, display:none or visibility:hidden. Order is
// DOM order: a tabindex above 0 is taken at its DOM position, not honoured as
// an order. FocusFirst uses this rule too, so there is one.
function isTabbable(el, box) {
    if (!(el.tabIndex >= 0) || el.disabled || (el.tagName === 'INPUT' && el.type === 'hidden')) return false;
    const view = el.ownerDocument.defaultView;
    for (let n = el; n; n = n.parentElement) {
        if (n.hidden || n.hasAttribute('inert')) return false;
        const style = view.getComputedStyle(n);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (n === box) break;
    }
    return true;
}

export function tabbables(box) {
    return [...box.querySelectorAll('*')].filter((el) => isTabbable(el, box));
}

// The traps, newest last. Only the newest acts. A trap is keyed by its
// container's text, so a release finds it even after a patch removed the element.
const traps = [];
let doc = null;

function newest() { return traps[traps.length - 1]; }

// Tab from the last tabbable goes to the first, Shift+Tab from the first to the
// last; with none, focus stays on the container. The middle is the browser's. The trap acts on Tab and Shift+Tab only: Alt+Tab, Ctrl+Tab and Meta+Tab are the browser's or the system's
// (a chord), and are neither canceled nor moved. A container marked `data-tab-steps` takes the middle steps too: Tab goes to the next tabbable and Shift+Tab to the previous one (round the ends), by the
// trap's own tabbable rule, for a container where the browser's own order is not the container's (Firefox leaves out a button and then lets the focus fall to the body).
function onKeydown(ev) {
    const t = newest();
    if (!t || ev.key !== 'Tab' || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const box = t.el;
    const list = tabbables(box);
    const active = box.ownerDocument.activeElement;
    if (list.length === 0) { ev.preventDefault(); box.focus(); return; }
    const first = list[0], last = list[list.length - 1];
    if (box.hasAttribute('data-tab-steps') && list.includes(active)) {
        ev.preventDefault();
        list[(list.indexOf(active) + (ev.shiftKey ? list.length - 1 : 1)) % list.length].focus();
        return;
    }
    if (!box.contains(active)) { ev.preventDefault(); (ev.shiftKey ? last : first).focus(); return; }
    if (!ev.shiftKey && active === last) { ev.preventDefault(); first.focus(); }
    else if (ev.shiftKey && (active === first || active === box)) { ev.preventDefault(); last.focus(); }
    else if (active !== box && !list.includes(active)) {
        // A container inside the box that holds the keyboard (a click on its empty part focuses it): with no tabbable before it, Shift+Tab goes to the last; with none after it, Tab to the first.
        const before = (el) => !!(el.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (ev.shiftKey && !list.some(before)) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && list.every(before)) { ev.preventDefault(); first.focus(); }
    }
}

// Focus that lands outside the newest trap's container goes back to its first
// tabbable, else the container.
function onFocusin(ev) {
    const t = newest();
    if (!t || t.el.contains(ev.target)) return;
    (tabbables(t.el)[0] || t.el).focus();
}

// A trapped container marked `data-scroll-lock` keeps the wheel and the scrolling keys from the page behind it. `overscroll-behavior: contain` is not enough: a box with nothing to scroll does not hold the
// wheel in Firefox, nor does one at its end, and the veil is not a scroller at all; a key scrolls the page when the focus is on a button. So a scroll is let through only when an element between the
// pointer (or the focused element) and the container can scroll that way (it then scrolls, and no further); anything else is canceled, so the page never moves. A wheel with Ctrl held is the browser's
// zoom, and is left alone. The listeners exist only while a trap with the attribute does (`syncLock`).
function canScroll(el, dx, dy) {
    const s = el.ownerDocument.defaultView.getComputedStyle(el);
    const y = /auto|scroll/.test(s.overflowY) && el.scrollHeight > el.clientHeight && ((dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 0.5) || (dy < 0 && el.scrollTop > 0.5));
    const x = /auto|scroll/.test(s.overflowX) && el.scrollWidth > el.clientWidth && ((dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 0.5) || (dx < 0 && el.scrollLeft > 0.5));
    return y || x;
}

// The selectors in `data-scroll-also` that did not parse, each said once on the console.
const badAlso = new Set();

// True when an element from `target` up to the container can scroll the way (dx, dy) goes.
function scrollsThere(t, target, dx, dy) {
    for (let n = target instanceof Element ? target : null; n && t.el.contains(n); n = n.parentElement) {
        if (canScroll(n, dx, dy)) return true;
    }
    // The one scroller the container names as holding it (`data-scroll-also`, found by the container's `closest`), for a target inside that scroller. A selector that does not parse names nothing:
    // the event is judged as without the attribute, and the console says so once.
    const also = t.el.getAttribute('data-scroll-also');
    let holder = null;
    try {
        holder = also ? t.el.closest(also) : null;
    } catch (error) {
        if (!badAlso.has(also)) { badAlso.add(also); console.warn(`sigil runtime: data-scroll-also="${also}" is not a selector: it names nothing, and the lock holds`); }
    }
    return !!holder && target instanceof Element && holder.contains(target) && canScroll(holder, dx, dy);
}

// The way a wheel event scrolls, as the browser reports it: with Shift held and nothing on the X axis the browser scrolls sideways by the notch it reports on Y (Firefox); an event that
// already carries X is used as it is.
function onWheel(ev) {
    const t = newest();
    if (!t || !t.el.hasAttribute('data-scroll-lock') || ev.ctrlKey) return;
    const sideways = ev.shiftKey && ev.deltaX === 0;
    if (!scrollsThere(t, ev.target, sideways ? ev.deltaY : ev.deltaX, sideways ? 0 : ev.deltaY)) ev.preventDefault();
}

// The keys that scroll a page, as the way they go (dx, dy). Space is one only where it is not a control's own: a button, link or summary takes it as a click.
const SCROLL_KEYS = { PageDown: [0, 1], PageUp: [0, -1], ArrowDown: [0, 1], ArrowUp: [0, -1], ArrowRight: [1, 0], ArrowLeft: [-1, 0], Home: [0, -1], End: [0, 1], ' ': [0, 1] };

// With Ctrl held (Cmd on macOS), Home, End and the up and down arrows take the page to its start or its end, whatever scroller the keyboard is in. A chord is the browser's: it is never canceled (a key with Alt,
// Ctrl or Meta held reaches no key binding either, patch 0030), so these chords are not stopped but the page is held where it is for the moments the browser's scrolling takes (`holdPage`). Alt chords and every
// other chord are left alone.
const CHORD_KEYS = { ctrl: ['Home', 'End', 'ArrowUp', 'ArrowDown'], meta: ['ArrowUp', 'ArrowDown'] };

// A key that is let through (one a field uses, or one a scroller inside the container takes) must not move the page behind either: Chromium scrolls the page from a field that has nowhere to go that way, and
// from a scroller at its end. So the page is held where it is for the moments the key's scrolling takes, and no longer than the last trap with the attribute: `syncLock` ends every hold when it goes.
const holds = new Set();
function holdPage() {
    const x = window.scrollX, y = window.scrollY;
    const back = () => { if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y); };
    const end = () => { window.removeEventListener('scroll', back, true); holds.delete(end); };
    window.addEventListener('scroll', back, true);
    holds.add(end);
    setTimeout(end, 600);
}

function onScrollKey(ev) {
    const t = newest();
    const way = SCROLL_KEYS[ev.key];
    if (!t || !t.el.hasAttribute('data-scroll-lock') || !way || ev.altKey) return;
    if (ev.ctrlKey || ev.metaKey) {
        if ((ev.ctrlKey && CHORD_KEYS.ctrl.includes(ev.key)) || (ev.metaKey && CHORD_KEYS.meta.includes(ev.key))) holdPage();
        return;
    }
    const target = ev.target instanceof Element ? ev.target : null;
    if (target && ev.key === ' ' && target.closest('button, a[href], summary, [role=button]')) return;
    if (target && t.el.contains(target) && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|VIDEO|AUDIO)$/.test(target.tagName))) { holdPage(); return; }
    const sign = ev.key === ' ' && ev.shiftKey ? -1 : 1;
    if (!scrollsThere(t, target, way[0] * sign, way[1] * sign)) ev.preventDefault();
    else holdPage();
}

// The wheel and key listeners are on the document only while a trap with the attribute is on the stack.
let locked = false;
function syncLock() {
    const want = traps.some((t) => t.el.hasAttribute('data-scroll-lock'));
    if (!want) [...holds].forEach((end) => end());
    if (want === locked) return;
    locked = want;
    const act = want ? 'addEventListener' : 'removeEventListener';
    doc[act]('wheel', onWheel, { capture: true, passive: false });
    doc[act]('keydown', onScrollKey, true);
}

// Restore for an ended trap (§3 C2): the element recorded when it began, if
// it is still on the page; else the trap under it, its first tabbable or its
// container; else nowhere.
function restoreFrom(t) {
    if (t.restoreTo && t.restoreTo.isConnected) { t.restoreTo.focus(); return; }
    const under = newest();
    if (under) (tabbables(under.el)[0] || under.el).focus();
}

// A trapped container that left the page with no release ends its trap as if
// released with restore (§3 C1); the trap under it acts again. Seen in the
// microtask after the removal, so a release queued in the same delivery wins.
function onMutation() {
    for (let i = traps.length - 1; i >= 0; i--) {
        if (traps[i].el.isConnected) continue;
        restoreFrom(traps.splice(i, 1)[0]);
    }
    syncLock();
}

function install(d) {
    if (doc === d) return;
    doc = d;
    d.addEventListener('keydown', onKeydown, true);
    d.addEventListener('focusin', onFocusin, true);
    new d.defaultView.MutationObserver(onMutation).observe(d, { childList: true, subtree: true });
}

// qliphoth_trap_focus: start a trap on `el`, the one element `text` names.
// Records what was focused, for a release with restore. Moves no focus.
export function qliphothTrapFocus(text, el) {
    install(el.ownerDocument);
    const active = el.ownerDocument.activeElement;
    traps.push({ text, el, restoreTo: active && active !== el.ownerDocument.body ? active : null });
    syncLock();
}

// qliphoth_release_focus: end the newest trap on `text`. With restore, focus
// returns as restoreFrom says, once the delivery has finished (element.focus() dispatches synchronously, as
// qliphoth_focus explains). A text with no trap is an error at once.
export function qliphothReleaseFocus(text, restore) {
    let i = traps.length - 1;
    while (i >= 0 && traps[i].text !== text) i--;
    if (i < 0) throw new Error(`sigil runtime: qliphoth_release_focus: ${text} has no trap (never trapped, released, or ended when it left the page)`);
    const [t] = traps.splice(i, 1);
    syncLock();
    if (restore) queueMicrotask(() => restoreFrom(t));
}
