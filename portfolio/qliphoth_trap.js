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
// last; with none, focus stays on the container. The middle is the browser's.
function onKeydown(ev) {
    const t = newest();
    if (!t || ev.key !== 'Tab') return;
    const box = t.el;
    const list = tabbables(box);
    const active = box.ownerDocument.activeElement;
    if (list.length === 0) { ev.preventDefault(); box.focus(); return; }
    const first = list[0], last = list[list.length - 1];
    if (!box.contains(active)) { ev.preventDefault(); (ev.shiftKey ? last : first).focus(); return; }
    if (!ev.shiftKey && active === last) { ev.preventDefault(); first.focus(); }
    else if (ev.shiftKey && (active === first || active === box)) { ev.preventDefault(); last.focus(); }
}

// Focus that lands outside the newest trap's container goes back to its first
// tabbable, else the container.
function onFocusin(ev) {
    const t = newest();
    if (!t || t.el.contains(ev.target)) return;
    (tabbables(t.el)[0] || t.el).focus();
}

// A trapped container marked `data-scroll-lock` keeps the wheel from the page behind it. `overscroll-behavior: contain` is not enough: a box with nothing to scroll does not hold the wheel in
// Firefox, nor does one at its end, and the veil is not a scroller at all. So a wheel scroll is let through only when an element between the pointer and the container can scroll that way
// (it then scrolls, and no further); anything else is canceled, so the page never moves. A scroll with Ctrl held is the browser's zoom, and is left alone.
function canScroll(el, dx, dy) {
    const s = el.ownerDocument.defaultView.getComputedStyle(el);
    const y = /auto|scroll/.test(s.overflowY) && el.scrollHeight > el.clientHeight && ((dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 0.5) || (dy < 0 && el.scrollTop > 0.5));
    const x = /auto|scroll/.test(s.overflowX) && el.scrollWidth > el.clientWidth && ((dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 0.5) || (dx < 0 && el.scrollLeft > 0.5));
    return y || x;
}

function onWheel(ev) {
    const t = newest();
    if (!t || !t.el.hasAttribute('data-scroll-lock') || ev.ctrlKey) return;
    for (let n = ev.target instanceof Element ? ev.target : null; n && t.el.contains(n); n = n.parentElement) {
        if (canScroll(n, ev.deltaX, ev.deltaY)) return;
    }
    ev.preventDefault();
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
}

function install(d) {
    if (doc === d) return;
    doc = d;
    d.addEventListener('keydown', onKeydown, true);
    d.addEventListener('focusin', onFocusin, true);
    d.addEventListener('wheel', onWheel, { capture: true, passive: false });
    new d.defaultView.MutationObserver(onMutation).observe(d, { childList: true, subtree: true });
}

// qliphoth_trap_focus: start a trap on `el`, the one element `text` names.
// Records what was focused, for a release with restore. Moves no focus.
export function qliphothTrapFocus(text, el) {
    install(el.ownerDocument);
    const active = el.ownerDocument.activeElement;
    traps.push({ text, el, restoreTo: active && active !== el.ownerDocument.body ? active : null });
}

// qliphoth_release_focus: end the newest trap on `text`. With restore, focus
// returns as restoreFrom says, once the delivery has finished (element.focus() dispatches synchronously, as
// qliphoth_focus explains). A text with no trap is an error at once.
export function qliphothReleaseFocus(text, restore) {
    let i = traps.length - 1;
    while (i >= 0 && traps[i].text !== text) i--;
    if (i < 0) throw new Error(`sigil runtime: qliphoth_release_focus: ${text} has no trap (never trapped, released, or ended when it left the page)`);
    const [t] = traps.splice(i, 1);
    if (restore) queueMicrotask(() => restoreFrom(t));
}
