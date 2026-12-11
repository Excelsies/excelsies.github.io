// The actor model's event bindings: how a `q-on-<event>` vnode prop becomes a
// listener that delivers to the module's exported qliphoth_event. Carved out of
// sigil_runtime.js (split first: it sits at the file-size ceiling), which calls
// bindQliphothEvent from applyVnodeProps. It reads the runtime's live
// `wasmExports` and its `writeSigilString`.

import { wasmExports, writeSigilString } from './sigil_runtime.js';

// An actor-model binding (docs/specs/ACTOR-MODEL.md §4, §7). The view lowered a
// binding to a vnode prop `q-on-<event>` holding the index of that binding in
// the render, and `q-payload-<event>` naming what the event carries: `value`
// (the target's value, as text), `checked` (as arg 0/1), `key` (as text), or
// nothing. The module's exported `qliphoth_event(index, text, arg)` takes it
// from there: it looks the binding up, builds the addressed envelope, delivers
// it and re-renders. No broadcast, and no function-table index.
// Whether a key went down on a control (a button, link, input, select, textarea or summary): the browser's own action for
// Enter and Space there is a click or an edit, which a document-wide handler must not repeat.
const onControl = (t) => !!t && !!t.closest && !!t.closest('button, a[href], input, select, textarea, summary');

const NAVIGATION_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
const isField = (t) => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
// A field that takes typed keys, Backspace among them: a text-like input, a textarea, a select (type-ahead), an editable element. A checkbox, radio,
// range, color or file input, a button input, a button and a link are not (their keys are activation, not typing).
const TYPING_INPUTS = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number', 'date', 'datetime-local', 'month', 'week', 'time']);
const takesTyping = (t) => !!t && (t.isContentEditable || /^(TEXTAREA|SELECT)$/.test(t.tagName) || (t.tagName === 'INPUT' && TYPING_INPUTS.has(String(t.type).toLowerCase())));

// The keys 'keyown' takes over on an element: moving through a list, choosing, closing. Not while Alt, Ctrl, Meta or Shift is held (Shift+Arrow selects text in the field: that is the field's), and never during an IME composition (those
// keys then belong to the input method).
const OWNED_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Enter', 'Escape']);

// An element that scrolls on its own and takes the navigation keys while the keyboard is in it (or in anything it holds): marked `data-key-scroll`.
const inScroller = (t) => !!t && !!t.closest && !!t.closest('[data-key-scroll]');

// A field that keeps the keys typed into it: marked `data-key-field`. A key binding does not deliver a key that went down in it, Escape apart (a page's Escape still closes what the field is in),
// so typing costs the app nothing; the app reads the field when it changes.
const keepsKeys = (t) => !!t && !!t.closest && !!t.closest('[data-key-field]');

// A list that owns its keys: marked `data-key-list="<keys>"` (key names as `KeyboardEvent.key` has them, space-separated, except that the space bar is written `Space`), on the element whose own key
// binding moves through the list. For a key that went down in it: a key it owns is delivered by the element bindings only (a document key binding does not deliver it again; a `q-on-outside` binding
// is an element-scope one here and delivers it), and not at all while the list names it in `data-key-still` (a key that would move nothing now: the first item's ArrowUp, the last item's End); Escape
// is delivered by the document bindings only (the page's Escape closes what the list is in), and by no `element` or `outside` binding; any other key is delivered by none. Ownership is by the key's
// name, with Shift alone not changing what is owned or delivered; a key pressed with Alt, Ctrl or Meta held is a chord and is the list's only if `data-key-through` names that exact chord (below). It decides
// the cancel of a still navigation key's browser action (so the page does not scroll): that is done when Shift is not held (a chord never reaches this far), the rule `keynav` has, so Alt+ArrowLeft (Back) and Ctrl+Home are the browser's wherever the selection is. An attribute that is present and empty owns no key
// and removes every key binding's delivery inside the element but Escape's; it says so once on the console. A list carries the mark; nothing changes for an element without it.
let warnedEmptyKeyList = false;
const keyName = (event) => (event.key === ' ' ? 'Space' : event.key);
const keyNames = (value) => (value || '').split(/\s+/).filter(Boolean);
// A key pressed with Alt, Ctrl or Meta held is a chord, and for every key binding (an element's, an `outside` one, the document's), inside a list or not, a chord is delivered to none and its browser action is left alone,
// unless an element names that exact chord in `data-key-through`: its modifiers in the order Ctrl, Alt, Meta, Shift, a `+` after each, then the key's name (`Alt+ArrowDown`, `Ctrl+Alt+ArrowDown` and `Alt+Shift+ArrowDown`
// are three chords; Shift alone with a key is the key, as before). The element is the key's nearest `data-key-list` (which must also own the key), else its nearest `data-key-through`; a named chord is delivered by the
// element bindings only, as an owned key is. A key that is itself a modifier or a lock (Alt, Control, Meta, Shift, AltGraph, CapsLock, NumLock, ScrollLock, OS) is nobody's key: it reaches no binding and is not canceled.
const MODIFIER_KEYS = new Set(['Alt', 'Control', 'Meta', 'Shift', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'OS']);
const chordHeld = (event) => event.altKey || event.ctrlKey || event.metaKey;
const chordSpelling = (event, name) => `${event.ctrlKey ? 'Ctrl+' : ''}${event.altKey ? 'Alt+' : ''}${event.metaKey ? 'Meta+' : ''}${event.shiftKey ? 'Shift+' : ''}${name}`;
// A token of `data-key-through` that can never match is a mistake: modifiers out of the order Ctrl, Alt, Meta, Shift, a lowercase or unknown modifier word, Shift alone with no Alt, Ctrl or Meta. One console warning names it.
let warnedBadThrough = false;
const THROUGH_TOKEN = /^((?:Ctrl\+)?(?:Alt\+)?(?:Meta\+)?)((?:Shift\+)?)(.+)$/;
function badThroughToken(token) {
    const parts = THROUGH_TOKEN.exec(token);
    return !parts || !parts[1] || (parts[3].length > 1 && parts[3].includes('+'));
}
function chordNamed(event, holder, name) {
    const attribute = holder.getAttribute('data-key-through');
    if (attribute === null) return false;
    const tokens = keyNames(attribute);
    if (!warnedBadThrough && (tokens.length === 0 || tokens.some(badThroughToken))) {
        warnedBadThrough = true;
        console.warn(`sigil runtime: data-key-through="${attribute}" holds a chord that can never match (modifiers go in the order Ctrl, Alt, Meta, Shift, capitalized, with at least one of Ctrl, Alt, Meta; an empty value names nothing)`);
    }
    return tokens.includes(chordSpelling(event, name));
}
function chordKeptOut(event, scope) {
    const target = event.target && event.target.closest ? event.target : null;
    const list = target && target.closest('[data-key-list]');
    const holder = list || (target && target.closest('[data-key-through]'));
    const name = keyName(event);
    if (!holder || (list && !keyNames(list.getAttribute('data-key-list')).includes(name)) || !chordNamed(event, holder, name)) return true;
    return scope === 'document';
}
function keyedOut(event, scope) {
    if (MODIFIER_KEYS.has(event.key)) return true;
    if (chordHeld(event)) return chordKeptOut(event, scope);
    const list = event.target && event.target.closest ? event.target.closest('[data-key-list]') : null;
    if (!list) return false;
    if (event.key === 'Escape') return scope !== 'document';
    const owned = keyNames(list.getAttribute('data-key-list'));
    if (owned.length === 0 && !warnedEmptyKeyList) {
        warnedEmptyKeyList = true;
        console.warn('sigil runtime: data-key-list is empty: the list owns no key, so no key binding inside it is delivered');
    }
    const name = keyName(event);
    if (!owned.includes(name)) return true;
    if (keyNames(list.getAttribute('data-key-still')).includes(name)) {
        // A still key (plain, or with Shift) is held back; `data-key-through` lets only a chord through (above).
        if (NAVIGATION_KEYS.has(event.key) && !event.shiftKey) event.preventDefault();
        return true;
    }
    return scope === 'document';
}

// A key the browser would answer on its own, and the app wants canceled while the keyboard is in some element: `data-key-cancel="<chords>"` on that element or an ancestor of the key's target (the nearest
// one counts), chords separated by spaces. A chord is a key name as `KeyboardEvent.key` has it (the space bar is `Space`), with `Alt+` in front for the key pressed with Alt held: a bare name matches only
// when none of Alt, Ctrl and Meta is held (Shift may be), `Alt+Name` only with Alt held and neither Ctrl nor Meta, so a chord the attribute did not spell (Ctrl+Home, Alt+Home, a Meta chord) stays the
// browser's. It cancels the browser's action only (`preventDefault`): delivery, ownership and the `data-key-list` and `data-key-still` rules are untouched. An empty attribute cancels nothing.
function keyCancel(event) {
    const el = event.target && event.target.closest ? event.target.closest('[data-key-cancel]') : null;
    if (!el || event.ctrlKey || event.metaKey || (event.altKey && event.shiftKey)) return;
    const chord = event.altKey ? `Alt+${keyName(event)}` : keyName(event);
    if (keyNames(el.getAttribute('data-key-cancel')).includes(chord)) event.preventDefault();
}

// Returns what to deliver, or null for an event the binding does not take (no delivery at all).
function qliphothPayload(rule, event) {
    const t = event && event.target;
    if (rule === 'value') return { text: t && t.value != null ? String(t.value) : '', arg: 0n };
    if (rule === 'checked') return { text: '', arg: t && t.checked ? 1n : 0n };
    // 'cancel' (bound on contextmenu or auxclick of the element that wants the gesture): the browser's own action for the event is canceled and the button that made it is delivered in the text ("2" the right
    // button's menu, "1" the middle button's release); the Wire keeps its own `arg`, as 'tap' does. Only the middle button's auxclick is taken (any other button's auxclick is the browser's, nothing canceled and
    // nothing delivered). Any other event type bound with it is neither canceled nor delivered.
    if (rule === 'cancel') {
        if (!event || (event.type !== 'contextmenu' && event.type !== 'auxclick')) return null;
        if (event.type === 'auxclick' && event.button !== 1) return null;
        event.preventDefault();
        return { text: event.type === 'contextmenu' ? '2' : String(event.button), arg: 0n };
    }
    // 'tap' (bound on click): the kind of pointer that made the click, as the event's own `pointerType` ("touch", "mouse" or "pen"), in the text; empty when the event carries none (a click a key made, or an
    // engine whose click is not a pointer event). The arg is left to the wire's own.
    if (rule === 'tap') return { text: event && typeof event.pointerType === 'string' ? event.pointerType : '', arg: 0n };
    // 'keyown': one of OWNED_KEYS pressed in this element (a text field the app draws a result list for): the browser's action (the caret jumping to the start on ArrowUp,
    // a form submit on Enter) is canceled and the event goes no further, so a page-wide key handler never sees it; every other key is not delivered and goes on as usual, typing
    // included. With Shift held (Shift+Arrow selects text in the field) the key is the field's too. The flags are those of 'key'.
    if (rule === 'keyown') {
        if (!event || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !OWNED_KEYS.has(event.key)) return null;
        event.preventDefault();
        event.stopPropagation();
        const held = (onControl(event.target) ? 16 : 0) | (takesTyping(event.target) ? 32 : 0);
        return { text: String(event.key), arg: BigInt(held) };
    }
    // The key name is the text, as before; the modifiers held are the arg, as bit flags (Alt 1, Ctrl 2, Meta 4, Shift 8) and whether it went down on a control (16).
    // 'keynav' is a key event the app handles itself: the browser's own action for a navigation key (an arrow scrolls the
    // focused list, Home and End jump the page) is canceled, unless Alt, Ctrl, Meta or Shift is held (Shift+Arrow selects
    // text) or the key is typed into a field.
    if (rule === 'key' || rule === 'keynav') {
        if (event && event.key !== 'Escape' && keepsKeys(event.target)) return null;
        if (rule === 'keynav' && event && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && NAVIGATION_KEYS.has(event.key) && !isField(event.target) && !inScroller(event.target)) {
            event.preventDefault();
        }
        const held = event ? (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0) | (onControl(event.target) ? 16 : 0) | (takesTyping(event.target) ? 32 : 0) | (inScroller(event.target) ? 64 : 0) : 0;
        return { text: event && event.key != null ? String(event.key) : '', arg: BigInt(held) };
    }
    return { text: '', arg: 0n };
}

// Whether `target` is inside an element whose aria-controls names `el`.
function qliphothControlledBy(el, target) {
    if (!el.id) return false;
    for (const c of el.ownerDocument.querySelectorAll('[aria-controls]')) {
        if (c.getAttribute('aria-controls') === el.id && c.contains(target)) return true;
    }
    return false;
}

// Deliver one event to the module's exported qliphoth_event, or say why not.
function qliphothDeliver(prop, eventName, index, text, arg) {
    const deliver = wasmExports && wasmExports.qliphoth_event;
    if (typeof deliver !== 'function') {
        throw new Error(`sigil runtime: ${prop} is bound, but the module exports no qliphoth_event to deliver it to${wasmExports ? '' : ' (no wasm exports registered: instantiate through instantiateWasm() or loadWasm())'}`);
    }
    try {
        // Every Sigil value crosses as an i64: a string as its heap handle.
        deliver(BigInt(index), BigInt(writeSigilString(text)), arg);
    } catch (e) {
        throw new Error(`sigil runtime: qliphoth_event(${index}) for ${eventName} failed: ${e && e.message}`, { cause: e });
    }
}

// `q-on-media:<feature>:<value>` (docs/specs/A11Y-HOST-SPEC.md §9, SIGIL-913):
// the media query `(<feature>: <value>)`, delivered as arg 1 (matches) or 0.
// The current value goes once per bind, in the microtask after it (never inside
// the render that bound it), if the element is still on the page and this is
// still its binding; a change goes while the element is on the page; once the
// element has left, the listener removes itself and delivers nothing. A host
// with no matchMedia is an error at once, never a binding that never fires.
function bindMedia(el, prop, index, rule, key) {
    const win = el.ownerDocument.defaultView;
    if (!win || typeof win.matchMedia !== 'function') {
        throw new Error(`sigil runtime: ${prop}: this host has no matchMedia, so a media binding cannot be told its query's value`);
    }
    const colon = key.indexOf(':');
    const query = colon < 0 ? `(${key})` : `(${key.slice(0, colon)}: ${key.slice(colon + 1)})`;
    const mql = win.matchMedia(query);
    const current = () => el.__sigilOn && el.__sigilOn[prop] && el.__sigilOn[prop].listener === listener;
    const send = () => qliphothDeliver(prop, query, index, '', mql.matches ? 1n : 0n);
    function listener() {
        // Gone from the page, or no longer the element's binding (a re-bind
        // replaced it): remove itself and deliver nothing, never to a stale index.
        if (!el.isConnected || !current()) {
            mql.removeEventListener('change', listener);
            if (current()) delete el.__sigilOn[prop];
            return;
        }
        send();
    }
    mql.addEventListener('change', listener);
    (el.__sigilOn ??= {})[prop] = { listener, eventName: 'change', value: index, payload: rule, target: mql };
    queueMicrotask(() => { if (el.isConnected && current()) send(); });
}

// 'drag' (bound on pointerdown): the host follows the pointer itself, with no message to the module while it moves, and tells the module once,
// when the pointer is released after moving: the text is "x,y,w,h" (the dragged element's center in window coordinates, so where the pointer grabbed it does
// not matter, and the window's size) and the arg is 1. The
// element is moved with a transform while the pointer is down (data-dragging is set) and put back at the release, so the module's next view
// decides where it is. A press whose pointer never travels 8 px (10 for touch) from where it went down, in a straight line, is no drag: nothing is delivered and the click goes through as usual. The click that
// follows a drag is swallowed once.
const DRAG_START = 8, DRAG_START_TOUCH = 10;
function bindDrag(el, prop, index, eventName) {
    const down = (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const id = e.pointerId, startX = e.clientX, startY = e.clientY;
        const limit = e.pointerType === 'touch' ? DRAG_START_TOUCH : DRAG_START;
        let moved = false;
        try { el.setPointerCapture(id); } catch (_) { /* a synthetic event has no pointer to capture */ }
        const move = (m) => {
            if (m.pointerId !== id) return;
            const dx = m.clientX - startX, dy = m.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < limit) return;
            moved = true;
            el.setAttribute('data-dragging', 'true');
            el.style.transform = `translate(${dx}px, ${dy}px)`;
        };
        const stop = (u) => {
            if (u.pointerId !== id) return false;
            el.removeEventListener('pointermove', move);
            el.removeEventListener('pointerup', up);
            el.removeEventListener('pointercancel', stop);
            try { el.releasePointerCapture(id); } catch (_) { /* already released */ }
            el.style.transform = '';
            el.removeAttribute('data-dragging');
            return true;
        };
        const up = (u) => {
            const was = moved;
            const r = el.getBoundingClientRect(); // where the element is now, before the transform is taken off
            if (!stop(u) || !was) return;
            const swallow = (c) => { c.stopImmediatePropagation(); c.preventDefault(); };
            el.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => el.removeEventListener('click', swallow, true), 60);
            qliphothDeliver(prop, eventName, index, `${Math.round(r.left + r.width / 2)},${Math.round(r.top + r.height / 2)},${window.innerWidth},${window.innerHeight}`, 1n);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', stop);
    };
    el.addEventListener(eventName, down);
    (el.__sigilOn ??= {})[prop] = { listener: down, eventName, value: index, payload: 'drag', target: el };
}

export function bindQliphothEvent(el, prop, index, rule) {
    // `q-on-<event>` binds the element. `q-on-document:<event>` binds the
    // document while the element is on the page (a keydown for Escape, say), and
    // `q-on-outside:<event>` the same, but only for targets outside the element
    // and outside its controller, any element whose aria-controls names it (a
    // pointerdown for outside-press; pressing the trigger of an open popover is
    // not outside it, as in Radix). A scoped listener whose element has left
    // the page removes itself and delivers nothing: no stale listener survives.
    const spec = prop.slice('q-on-'.length);
    const colon = spec.indexOf(':');
    const scope = colon < 0 ? 'element' : spec.slice(0, colon);
    const eventName = colon < 0 ? spec : spec.slice(colon + 1);
    if (scope === 'media') return bindMedia(el, prop, index, rule, eventName);
    if (scope !== 'element' && scope !== 'document' && scope !== 'outside') {
        throw new Error(`sigil runtime: ${prop}: "${scope}" is not a binding scope (document, outside, media)`);
    }
    if (rule === 'drag' && scope === 'element') return bindDrag(el, prop, index, eventName);
    const target = scope === 'element' ? el : el.ownerDocument;
    const listener = (event) => {
        if (scope !== 'element') {
            if (!el.isConnected) {
                target.removeEventListener(eventName, listener);
                if (el.__sigilOn && el.__sigilOn[prop] && el.__sigilOn[prop].listener === listener) delete el.__sigilOn[prop];
                return;
            }
            if (scope === 'outside' && (el.contains(event.target) || qliphothControlledBy(el, event.target))) return;
            // A document binding with no payload (an `on_document` that wants to know only that the event happened) hears an event no element binding of the app delivered: the delivery that an element's own
            // binding made is the app's notice already, and a second one is a second render that draws nothing new.
            if (scope === 'document' && rule === '' && event.__sigilDelivered === true) return;
        }
        if (eventName === 'keydown' && (rule === 'key' || rule === 'keynav')) keyCancel(event);
        if (eventName === 'keydown' && (rule === 'key' || rule === 'keynav') && keyedOut(event, scope)) return;
        const payload = qliphothPayload(rule, event);
        if (payload === null) return;
        if (scope === 'element') event.__sigilDelivered = true;
        qliphothDeliver(prop, eventName, index, payload.text, payload.arg);
    };
    target.addEventListener(eventName, listener);
    (el.__sigilOn ??= {})[prop] = { listener, eventName, value: index, payload: rule, target };
}

// Remove the scoped listeners (document, outside, media) of `node` and every
// element under it, at once, and return `node` (SIGIL-930). The runtime calls
// it where a patch removes or replaces a subtree, or a mount clears its
// container: a scoped listener lives on the document or a MediaQueryList, not
// on the element, so it would otherwise wait for its next event to notice the
// element had gone. An element's own listeners go with the element.
export function unbindScoped(node) {
    if (!node || node.nodeType !== 1) return node;
    for (const el of [node, ...node.querySelectorAll('*')]) {
        const on = el.__sigilOn;
        if (!on) continue;
        for (const prop of Object.keys(on)) {
            const b = on[prop];
            if (!b.target || b.target === el) continue;
            b.target.removeEventListener(b.eventName, b.listener);
            delete on[prop];
        }
    }
    return node;
}

