// The actor model's host imports: the `wasm` import module. Carved out of
// sigil_runtime.js, which hands this module the exports it registers (the full
// split of the runtime is SIGIL-265).

import { qliphothAnchor } from './qliphoth_anchor.js';
import { unbindScoped } from './qliphoth_events.js';
import { tabbables, qliphothTrapFocus, qliphothReleaseFocus } from './qliphoth_trap.js';

let wasmExports = null;
// The runtime's vdom internals, handed in by createImports: the layers need them.
let readLengthPrefixedString, writeSigilString, renderVnodeToDom, vnodes, fragmentContainers, vnodeToDom;

export function qliphothSetExports(exports) {
    wasmExports = exports;
    if (typeof document !== 'undefined' && !focusRevealInstalled) {
        document.addEventListener('focusin', revealSideways);
        document.addEventListener('scroll', showScrolling, true);
        focusRevealInstalled = true;
    }
    // Back and forward reach the app only if it can hear them: one popstate
    // listener, installed once, and only for a module that exports
    // qliphoth_location. A module without it gets none.
    if (exports && typeof exports.qliphoth_location === 'function' && typeof window !== 'undefined' && !popstateInstalled) {
        window.addEventListener('popstate', () => qliphothDeliverLocation('popstate'));
        popstateInstalled = true;
    }
}

let popstateInstalled = false;

// A scroller marked `data-scroll-indicator` shows its scrolling the way an overlay scroll indicator does: its parent gets the thumb's place and length as custom properties, and
// `--scroll-indicator-shown` is 1 while it scrolls and for a second after. The page draws the thumb from them; nothing is delivered to the app.
const scrollIndicatorTimers = new WeakMap();

function showScrolling(event) {
    const box = event.target;
    if (!(box instanceof Element) || !box.hasAttribute('data-scroll-indicator') || !box.parentElement) return;
    const holder = box.parentElement;
    const css = getComputedStyle(holder);
    const inset = parseFloat(css.getPropertyValue('--scroll-indicator-inset')) || 0;
    const least = parseFloat(css.getPropertyValue('--scroll-indicator-min')) || 0;
    const track = box.clientHeight - 2 * inset;
    const range = box.scrollHeight - box.clientHeight;
    if (track <= 0 || range <= 0) return;
    const size = Math.min(track, Math.max(least, track * box.clientHeight / box.scrollHeight));
    const top = box.offsetTop + inset + (track - size) * Math.min(1, Math.max(0, box.scrollTop / range));
    holder.style.setProperty('--scroll-indicator-top', `${top}px`);
    holder.style.setProperty('--scroll-indicator-size', `${size}px`);
    holder.style.setProperty('--scroll-indicator-shown', '1');
    clearTimeout(scrollIndicatorTimers.get(holder));
    scrollIndicatorTimers.set(holder, setTimeout(() => holder.style.setProperty('--scroll-indicator-shown', '0'), 1000));
}

// A box that scrolls sideways shows what takes focus in it. Firefox leaves a focused element where it is when any part of it shows, and moves a box only when the element is wholly out of it: a field
// that is half in the box stayed half in it when Tab reached it (Chrome scrolls until all of it shows). The box is scrolled the least that shows the element, and an element wider than the box has
// its start edge put at the box's (what a click on it does). An element marked `data-focus-still` is left where it is, as the Focus effect leaves it.
let focusRevealInstalled = false;

function revealSideways(event) {
    const el = event.target;
    if (!(el instanceof Element) || el.hasAttribute('data-focus-still')) return;
    for (let box = el.parentElement; box; box = box.parentElement) {
        const overflow = getComputedStyle(box).overflowX;
        if ((overflow === 'auto' || overflow === 'scroll') && box.scrollWidth > box.clientWidth) {
            // Rectangles are in viewport pixels and the box's own lengths (clientWidth, scrollLeft) in its own: under CSS `zoom` (or a transform) they differ by the box's real factor, drawn width over layout width.
            const b = box.getBoundingClientRect();
            const k = b.width / box.offsetWidth;
            const edge = b.left + box.clientLeft * k;
            const room = box.clientWidth * k;
            const r = el.getBoundingClientRect();
            if (r.left < edge || r.right > edge + room) {
                box.scrollLeft += (r.left < edge || r.width > room ? r.left - edge : r.right - edge - room) / k;
            }
            return;
        }
    }
}

// The most characters of the address's fragment delivered to the app: the longest the app reads (its own bound is the same number).
const LOCATION_MAX = 256;

// The app's exported qliphoth_location(path), with this page's fragment. A module with no such export is an error, never a location
// change nobody heard.
function qliphothDeliverLocation(why) {
    const fire = wasmExports && wasmExports.qliphoth_location;
    if (typeof fire !== 'function') {
        throw new Error(`sigil runtime: ${why} changed the location, but the module exports no qliphoth_location to deliver it to`);
    }
    // The app is handed the fragment alone: its places are fragments (`#/...`), and the path and the query are the host's and the referrer's, so they never reach it and cost it nothing. An address with no fragment, and
    // a fragment longer than the app reads (text a stranger controls: writeSigilString copies all of it), is the app's select screen `#/`.
    let path = window.location.hash;
    if (path === '' || path.length > LOCATION_MAX) path = '#/';
    fire(BigInt(writeSigilString(path)));
    // A new location is shown from the top, as a page load is: the window kept the scroll position of the place it came from, and
    // focusing the new place's container does not move a window that already shows part of it. Anything the app focuses in the
    // delivery (a Focus effect, performed in a microtask after this) is then brought into view from the top. Elements the app builds
    // for the new place start at their own scroll top.
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
}

// qliphoth_navigate(url): the actor model's Navigate effect. The same origin is
// an in-app route: history.pushState at once, no page load, then
// qliphoth_location(path) in a microtask, once the delivery that asked for it
// has finished (one delivery at a time, as with Focus). A module that cannot
// hear it is an error at once. Another origin is a real page load:
// location.assign. Not built: replace (vs push), scroll restoration, a Link.
function qliphothNavigate(url) {
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin) {
        window.location.assign(target.href);
        return;
    }
    if (!(wasmExports && typeof wasmExports.qliphoth_location === 'function')) {
        throw new Error(`sigil runtime: qliphoth_navigate(${url}) changed the location, but the module exports no qliphoth_location to deliver it to`);
    }
    window.history.pushState(null, '', target.href);
    queueMicrotask(() => qliphothDeliverLocation(`qliphoth_navigate(${url})`));
}

// Host functions an `extern "wasm" { … }` block reaches: the compiler imports
// every function declared in such a block from the module named `wasm`.
//
// qliphoth_after(ms, token): the actor model's After effect
// (docs/specs/ACTOR-MODEL.md §6) without a closure or a function-table index.
// After `ms`, the runtime calls the module's exported `qliphoth_timer(token)`,
// and the app's host looks the token up and delivers the envelope it stands for.
// A module with no such export, or a qliphoth_timer that throws, is an error
// thrown from the timer callback, where the page's error reporting sees it.
function qliphothAfter(ms, token) {
    const delay = Math.max(0, Number(ms));
    const t = BigInt(token);
    return setTimeout(() => {
        const fire = wasmExports && wasmExports.qliphoth_timer;
        if (typeof fire !== 'function') {
            throw new Error(`sigil runtime: qliphoth_after(${delay}, ${t}) fired, but the module exports no qliphoth_timer to deliver it to${wasmExports ? '' : ' (no wasm exports registered: instantiate through instantiateWasm() or loadWasm())'}`);
        }
        try {
            fire(t);
        } catch (e) {
            throw new Error(`sigil runtime: qliphoth_timer(${t}) failed: ${e && e.message}`, { cause: e });
        }
    }, delay);
}

// qliphoth_layer(name, vnode): the actor model's portal layers (overlays,
// Daemon's ruling A on SIGIL-166). Mounts `vnode`, the host's fragment for one
// layer, into that layer's container: a `<div data-qliphoth-layer="name">`
// appended to <body> on first use. From then on the host patches it with
// diff_and_patch, like any mounted fragment. A name that is not a plain word,
// or a vnode that will not render, is an error, never a portal that went nowhere.
function qliphothLayer(nameRef, vnodeId) {
    const name = readLengthPrefixedString(nameRef);
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
        throw new Error(`sigil runtime: qliphoth_layer: ${JSON.stringify(name)} is not a layer name (a-z, 0-9 and -)`);
    }
    let container = [...document.body.children].find((c) => c.getAttribute('data-qliphoth-layer') === name);
    if (!container) {
        container = document.createElement('div');
        container.setAttribute('data-qliphoth-layer', name);
        document.body.appendChild(container);
    }
    const id = Number(vnodeId);
    const dom = renderVnodeToDom(id);
    if (!dom) throw new Error(`sigil runtime: qliphoth_layer(${name}): vnode ${id} did not render`);
    for (const c of container.children) unbindScoped(c); // SIGIL-930
    container.innerHTML = '';
    if (vnodes.get(id)?.isFragment) fragmentContainers.set(id, container);
    container.appendChild(dom);
    vnodeToDom.set(id, dom);
}

// What a Focus effect is for: moving keyboard focus. Focusing something the visitor operates (a link, button, field, summary, or
// anything in the tab order) also shows it: Firefox leaves a focused element where it is when any part of it shows, so a row cut off
// at the edge of its scroller stayed cut off, and the element is scrolled the least that shows all of it (never an element taller than
// its scroller). Focusing a container (tabindex="-1", a region that only receives focus so that keys and Tab continue from there)
// is not about showing it, and must not move the window at all: a place's container sits below its header, and aligning it to
// the edge of the window would push the header out.
function isControl(el) {
    // An element the app marks `data-focus-still` is focused where it is: the focus does not scroll anything, whatever the element is (a field the visitor is already looking at, a region it
    // only wants the keyboard in).
    if (el.hasAttribute('data-focus-still')) return false;
    return el.matches('a[href], button, input, select, textarea, summary, [contenteditable], [tabindex]:not([tabindex^="-"])');
}

function scrollIntoViewIfItFits(el) {
    let scroller = null;
    for (let p = el.parentElement; p; p = p.parentElement) {
        const overflow = getComputedStyle(p).overflowY;
        if ((overflow === 'auto' || overflow === 'scroll') && p.scrollHeight > p.clientHeight) { scroller = p; break; }
    }
    const box = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const r = el.getBoundingClientRect();
    // An element marked `data-focus-margin` is shown with its `scroll-margin` (the room the app wants around it: what follows a row, say), which the check counts too, so an element wholly in view but
    // closer to the edge than its margin is scrolled until the margin shows.
    const css = el.hasAttribute('data-focus-margin') ? getComputedStyle(el) : null;
    const above = css ? parseFloat(css.scrollMarginTop) || 0 : 0, below = css ? parseFloat(css.scrollMarginBottom) || 0 : 0;
    if (r.height + above + below <= box.bottom - box.top && (r.top - above < box.top || r.bottom + below > box.bottom)) {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
}

// A container or region the Focus effect gave the keyboard without showing it carries `data-script-focus="true"` for as long as it keeps it. A browser decides `:focus-visible` for script focus by the last
// input (Chromium: none yet, or the keyboard, matches), so a page that was only arrived at (by its address, a reload, a click or the app's own keys) could not keep a focus ring off a region the app focuses on
// arrival; with the mark the app's styles can. The mark is gone once the keyboard moves to something else, so a visitor who comes back to the element with Tab gets no mark.
function markScriptFocus(el) {
    if (document.activeElement !== el || el.hasAttribute('data-script-focus')) return;
    el.setAttribute('data-script-focus', 'true');
    const onBlur = () => setTimeout(() => {
        // The window or the tab losing focus blurs the element too, but it stays the active element (the keyboard comes back to it): that is not the visitor moving the keyboard, so the mark stays.
        if (document.activeElement === el) return;
        el.removeAttribute('data-script-focus');
        el.removeEventListener('blur', onBlur);
    }, 0);
    el.addEventListener('blur', onBlur);
}

// qliphoth_focus(target): the actor model's Focus effect. Moves focus to ONE
// element, after the patch that rendered it: `#id` (a plain id), or a CSS
// selector that must match exactly one element (the anchors' rule). No match,
// or more than one, is an error at once naming the target, never a focus that
// went nowhere or to whichever match came first. The focus itself waits for a
// microtask, because element.focus() dispatches `focus` synchronously: a
// component bound to it would otherwise be delivered to inside the delivery
// that asked for the focus. One delivery at a time.
function qliphothFocus(target) {
    const el = qliphothOne('qliphoth_focus', target);
    queueMicrotask(() => {
        if (!el.isConnected) throw qliphothLogged(new Error(`sigil runtime: qliphoth_focus: ${target} left the page before it could be focused`));
        if (isControl(el)) {
            el.focus();
            scrollIntoViewIfItFits(el);
            // Sideways too, without waiting for `focusin`, which a browser sends only while the document has focus (patch 0014's listener does the same where it comes); only if the focus took.
            if (document.activeElement === el) revealSideways({ target: el });
        } else {
            el.focus({ preventScroll: true });
            markScriptFocus(el);
        }
    });
}

// The one element `target` names: `#id` (a plain id), or a selector that must
// match exactly one element. Anything else is an error at once, naming it.
function qliphothOne(who, target) {
    let matches;
    if (/^#[A-Za-z_][\w-]*$/.test(target)) {
        const el = document.getElementById(target.slice(1));
        matches = el ? [el] : [];
    } else {
        try { matches = [...document.querySelectorAll(target)]; } catch (e) { throw qliphothLogged(new Error(`sigil runtime: ${who}: ${JSON.stringify(target)} is not a selector: ${e.message}`)); }
    }
    if (matches.length !== 1) {
        throw qliphothLogged(new Error(`sigil runtime: ${who}: ${target} must match exactly one element to focus; it matches ${matches.length}`));
    }
    return matches[0];
}


// qliphoth_focus_first(container): the actor model's FocusFirst effect. Focuses
// the container's first tabbable descendant in DOM order, else the container
// itself (Radix FocusScope's rule), once the delivery has finished, as Focus does.
function qliphothFocusFirst(container) {
    const box = qliphothOne('qliphoth_focus_first', container);
    queueMicrotask(() => {
        if (!box.isConnected) throw qliphothLogged(new Error(`sigil runtime: qliphoth_focus_first: ${container} left the page before it could be focused`));
        const first = tabbables(box)[0]; // qliphoth_trap.js: the one tabbable rule
        (first || box).focus();
    });
}

// qliphoth_fetch(url, token): the actor model's Fetch effect. Fetches `url`,
// then calls the module's exported `qliphoth_fetched(token, text, ok, status)`:
// ok 1 with the body for a 2xx response; ok 0 with the body and its status for
// any other; ok 0, status 0 and the error's message when the request failed.
// A module with no such export is an error, never a result that went nowhere.
function qliphothFetch(url, token) {
    const t = BigInt(token);
    const deliver = (ok, status, text) => {
        const fire = wasmExports && wasmExports.qliphoth_fetched;
        if (typeof fire !== 'function') {
            throw new Error(`sigil runtime: qliphoth_fetch(${url}) finished, but the module exports no qliphoth_fetched to deliver it to`);
        }
        fire(t, BigInt(writeSigilString(text)), BigInt(ok), BigInt(status));
    };
    fetch(url).then(
        async (r) => { const body = await r.text(); deliver(r.ok ? 1 : 0, r.status, body); },
        (e) => deliver(0, 0, String((e && e.message) || e)),
    );
}

// qliphoth_storage_set(key, value): the actor model's StorageSet effect, into
// localStorage. A key that starts with `session:` goes into sessionStorage instead, under the key without the prefix: state that should
// outlive a reload but not the tab. A localStorage that refuses the write (full, or blocked) throws, and the error reaches the page; it is
// never dropped. A sessionStorage that refuses it (quota, blocked, or no storage at all) is reported once to the console and the page carries
// on: a write that fails must not kill a module that holds the state in memory.
let qliphothSessionRefused = false;
function qliphothStorageSet(key, value) {
    if (!key.startsWith('session:')) {
        window.localStorage.setItem(key, value);
        return;
    }
    try {
        window.sessionStorage.setItem(key.slice('session:'.length), value);
    } catch (e) {
        if (!qliphothSessionRefused) {
            qliphothSessionRefused = true;
            console.error(`qliphoth: sessionStorage refused a write (${e && e.name}); the page keeps its state in memory and carries on`);
        }
    }
}

// A focus effect that cannot be done (its target is not on the page, or a trap was never set) is an error that is reported at once and loudly, but it is not thrown into the module that asked: a throw out of an import
// unwinds the module's stack and leaves its own lock held, so every later event fails ("a lock was acquired again by the task that holds it") and the next one traps. The error is thrown from a microtask instead, as
// an uncaught exception (one console error, the same message), and the delivery finishes as any other. Only the errors the focus effects raise on purpose carry `sigilFaultLogged` (`qliphothLogged`, set where each is
// made): a page that watches for a dead module can tell a fault that was only logged. Any other error thrown inside the effect keeps its own kind and is thrown again, unmarked.
function qliphothLogged(error) {
    error.sigilFaultLogged = true;
    return error;
}

function qliphothLoud(effect) {
    try {
        effect();
    } catch (e) {
        queueMicrotask(() => { throw e; });
    }
}

export function qliphothWasmImports(vdom) {
    ({ readLengthPrefixedString, writeSigilString, renderVnodeToDom, vnodes, fragmentContainers, vnodeToDom } = vdom);
    return {
        qliphoth_after: (ms, token) => { qliphothAfter(ms, token); },
        qliphoth_layer: (name, vnode) => { qliphothLayer(name, vnode); },
        qliphoth_focus: (id) => { qliphothLoud(() => qliphothFocus(readLengthPrefixedString(id))); },
        qliphoth_focus_first: (container) => { qliphothLoud(() => qliphothFocusFirst(readLengthPrefixedString(container))); },
        qliphoth_trap_focus: (container) => {
            const text = readLengthPrefixedString(container);
            qliphothLoud(() => qliphothTrapFocus(text, qliphothOne('qliphoth_trap_focus', text)));
        },
        qliphoth_release_focus: (container, restore) => {
            const text = readLengthPrefixedString(container);
            qliphothLoud(() => { try { qliphothReleaseFocus(text, Number(restore) !== 0); } catch (e) { throw qliphothLogged(e); } });
        },
        qliphoth_fetch: (url, token) => { qliphothFetch(readLengthPrefixedString(url), token); },
        qliphoth_navigate: (url) => { qliphothNavigate(readLengthPrefixedString(url)); },
        qliphoth_storage_set: (key, value) => { qliphothStorageSet(readLengthPrefixedString(key), readLengthPrefixedString(value)); },
        qliphoth_anchor: (floating, trigger, side, align, offset) => {
            qliphothAnchor(readLengthPrefixedString(floating), readLengthPrefixedString(trigger), readLengthPrefixedString(side), readLengthPrefixedString(align), offset);
        },
    };
}
