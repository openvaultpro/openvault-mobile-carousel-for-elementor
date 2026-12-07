(function () {
    'use strict';

    /* ─── Settings ─────────────────────────────────────── */
    // Injected via wp_add_inline_script — real types preserved (bool stays bool).
    var S = window.openvaultMobileCarousel || {};

    // Provide safe fallbacks without altering explicit values.
    function def(v, d) { return (v === undefined || v === null) ? d : v; }

    S.breakpoint       = def(S.breakpoint, 1024);
    S.i18n             = S.i18n || {};

    function t(key, fallback) { return S.i18n[key] || fallback; }


    var CHEVRON_LEFT  = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>';
    var CHEVRON_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>';

    /* ─── Carousel class → breakpoint map ──────────────── */
    var CLASS_MAP = {
        'mobile-carousel': S.breakpoint,
        'carrusel-mobile': S.breakpoint,
        'carrusel':        S.breakpoint
    };
    var CLASS_KEYS = Object.keys(CLASS_MAP);

    /* ─── Instance registry (WeakMap allows GC of detached nodes) ─── */
    var instances = new WeakMap();
    var tracked   = new Set(); // keep a set for iteration

    /* ─── Helpers ──────────────────────────────────────── */

    function getBreakpoint(el) {
        for (var i = 0; i < CLASS_KEYS.length; i++) {
            if (el.classList.contains(CLASS_KEYS[i])) return CLASS_MAP[CLASS_KEYS[i]];
        }
        return S.breakpoint;
    }

    /**
     * Elementor boxed containers structure:
     *   .e-con-boxed.carrusel > .e-con-inner > [widgets]
     * Scroll target is .e-con-inner when present.
     */
    function getScrollTarget(el) {
        var inner = el.querySelector(':scope > .e-con-inner');
        return inner || el;
    }

    // Non-rendered tags that must never count as slides. NOSCRIPT is emitted by
    // Elementor's lazy-load as a fallback sibling next to each <img>; counting it
    // produced phantom dots (e.g. 4 images → 8 dots) that scrolled to empty space.
    var NON_SLIDE_TAGS = { STYLE: 1, SCRIPT: 1, NOSCRIPT: 1, TEMPLATE: 1, LINK: 1, META: 1 };

    function cssOrder(node) {
        return parseInt(window.getComputedStyle(node).order, 10) || 0;
    }

    // Slides in VISUAL order, not DOM order. Elementor's per-breakpoint
    // "Order: Start/End" emits `order: -99999 / 99999`, so a widget that is
    // third in the DOM can render first on mobile. Every stop and dot is
    // derived from slides[0..n], so they must follow what the user sees. Flex semantics: ascending `order`, DOM index breaks ties.
    function getSlides(scrollEl) {
        var list = Array.prototype.filter.call(scrollEl.children, function (child) {
            if (NON_SLIDE_TAGS[child.tagName]) return false;
            // Elementor shape dividers are decoration layered over the container.
            if (child.classList && child.classList.contains('elementor-shape')) return false;
            // Skip nodes that render no box (hidden helpers / zero-size fallbacks).
            return child.offsetWidth > 0 || child.offsetHeight > 0;
        });
        var keyed = list.map(function (node, i) {
            return { node: node, order: cssOrder(node), i: i };
        });
        keyed.sort(function (a, b) { return (a.order - b.order) || (a.i - b.i); });
        return keyed.map(function (k) { return k.node; });
    }


    /* ─── Init ─────────────────────────────────────────── */

    function initCarousel(el) {
        if (instances.has(el)) return;

        try {
            var scrollEl = getScrollTarget(el);
            var slides   = getSlides(scrollEl);
            if (slides.length <= 1) return;

            var currentPage   = 0;
            var pages         = []; // scroll stops: [{ scroll, index }]
            var scrollTimer   = null;
            var loop          = true;
            var showArrows    = true;
            var showDots      = true;

            // Mouse drag-to-scroll state. Touch uses native scrolling, so drag
            // only handles mouse pointers. Opt out per carousel with .no-drag.
            var enableDrag      = true;
            var isDragging      = false;
            var dragCaptured    = false;
            var dragPointerId   = null;
            var dragStartX      = 0;
            var dragStartScroll = 0;
            var dragMoved       = 0;
            var suppressClick   = false;
            var DRAG_THRESHOLD  = 5;

            scrollEl.classList.add('emc-active');

            // Classes copied from the carousel element onto the scroll strip.
            // They must live on the strip (which may be a .e-con-inner CHILD of
            // the element) and only while the carousel is active on mobile, so
            // they are tracked here and removed in destroyCarousel.
            var stripClasses = [];
            function addStripClass(cls) {
                scrollEl.classList.add(cls);
                stripClasses.push(cls);
            }

            // Shadow padding utilities (emc-shadow, emc-shadow-{n}) and their
            // mobile-only variants (emc-m-shadow, emc-m-shadow-{n}).

            var container = document.createElement('div');
            container.className = 'emc-container';
            if (!showArrows) container.classList.add('emc-no-arrows');
            if (!showDots)   container.classList.add('emc-no-dots');


            el.parentNode.insertBefore(container, el);
            container.appendChild(el);

            var leftArrow  = null;
            var rightArrow = null;
            if (showArrows) {
                leftArrow  = document.createElement('button');
                rightArrow = document.createElement('button');
                leftArrow.className  = 'emc-arrow emc-left';
                rightArrow.className = 'emc-arrow emc-right';
                leftArrow.type  = 'button';
                rightArrow.type = 'button';
                leftArrow.setAttribute('aria-label',  t('prev', 'Previous'));
                rightArrow.setAttribute('aria-label', t('next', 'Next'));
                leftArrow.innerHTML  = CHEVRON_LEFT;
                rightArrow.innerHTML = CHEVRON_RIGHT;
                container.appendChild(leftArrow);
                container.appendChild(rightArrow);
            }

            // Compute the reachable scroll stops ("pages"). Each slide is a snap
            // target (scroll-snap-align:start), but the strip can't scroll past
            // maxScroll = scrollWidth - clientWidth. Slides whose start position
            // sits beyond maxScroll all clamp to the same final position, so they
            // must NOT each get their own dot — they share the last page. Result:
            // one dot per real scroll stop, matching how many times you can
            // advance. Handles several cards per view, peek and variable widths.
            var TOL = 2; // sub-pixel rounding slack

            // Distance from the strip's left edge to the snap landing line.
            // Padding on the strip pushes that line inward with
            // scroll-padding-inline, so every scroll target has to be measured
            // from it: aim at the raw edge instead and each stop lands one pad
            // short and the browser silently re-snaps.
            // Cached because computePages() calls it per slide; relayout()
            // clears it, which is the only point where the padding can change.
            var leadPadCache = null;
            function leadPad() {
                if (leadPadCache !== null) return leadPadCache;
                var cs = window.getComputedStyle(scrollEl);
                var p  = parseFloat(cs.scrollPaddingLeft); // unset resolves to 'auto' -> NaN
                if (isNaN(p)) p = parseFloat(cs.paddingLeft);
                leadPadCache = isNaN(p) ? 0 : p;
                return leadPadCache;
            }

            function slidePos(i) {
                var pos = rawPos(slides[i]);
                return pos < 0 ? 0 : pos;
            }

            // STEP mode: one stop per slide the strip can actually reach. Slides
            // beyond maxScroll all clamp to the same final position, so they share
            // the last page instead of each getting a dead dot.
            function computePagesStep(maxScroll) {
                var out = [];
                for (var i = 0; i < slides.length; i++) {
                    var pos = slidePos(i);
                    if (pos <= maxScroll - TOL) {
                        out.push({ scroll: pos, index: i });
                    } else {
                        break;
                    }
                }
                if (!out.length || out[out.length - 1].scroll < maxScroll - TOL) {
                    out.push({ scroll: maxScroll, index: slides.length - 1 });
                }
                return out;
            }


            function computePages() {
                var maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
                return computePagesStep(maxScroll);
            }

            var dotsContainer = null;
            var dots = [];
            if (showDots) {
                dotsContainer = document.createElement('div');
                dotsContainer.className = 'emc-dots';
                container.appendChild(dotsContainer);
            }


            // (Re)build one dot per page. Called on init and on relayout when the
            // page count changes (viewport/card-count change, late-loading images).
            function buildDots() {
                if (!dotsContainer) return;
                dotsContainer.innerHTML = '';
                dots = [];
                pages.forEach(function (_, i) {
                    var dot = document.createElement('button');
                    dot.className = 'emc-dot' + (i === currentPage ? ' active' : '');
                    dot.type = 'button';
                    dot.setAttribute('aria-label', t('goTo', 'Go to group %d').replace('%d', i + 1));
                    dotsContainer.appendChild(dot);
                    dots.push(dot);
                });
            }

            // A positioned strip (Elementor v4 atomic e-flexbox/e-div-block/e-grid
            // are position:relative) is the slides' offsetParent, so offsetLeft is
            // already strip-relative; subtracting the strip's own offset again
            // shifted every stop and added a dead last dot.
            function rawPos(node) {
                var base = node.offsetParent === scrollEl ? 0 : scrollEl.offsetLeft;
                return node.offsetLeft - base - leadPad();
            }


            pages = computePages();
            buildDots();

            function goToPage(index) {
                if (index < 0)                   index = loop ? pages.length - 1 : 0;
                else if (index >= pages.length)  index = loop ? 0 : pages.length - 1;
                currentPage = index;
                scrollEl.scrollTo({ left: pages[currentPage].scroll, behavior: 'smooth' });
                updateUI();
            }

            function updateUI() {
                dots.forEach(function (d, i) {
                    d.classList.toggle('active', i === currentPage);
                });
            }

            function next() { goToPage(currentPage + 1); }
            function prev() { goToPage(currentPage - 1); }


            function onScroll() {
                clearTimeout(scrollTimer);
                scrollTimer = setTimeout(function () {
                    var scrollPos = scrollEl.scrollLeft;
                    var closest     = 0;
                    var closestDist = Infinity;
                    for (var i = 0; i < pages.length; i++) {
                        var dist = Math.abs(pages[i].scroll - scrollPos);
                        if (dist < closestDist) {
                            closestDist = dist;
                            closest = i;
                        }
                    }
                    if (closest !== currentPage) {
                        currentPage = closest;
                        updateUI();
                    }
                }, 80);
            }

            function onLeftClick(e) {
                e.preventDefault();
                e.stopPropagation();
                prev();
            }
            function onRightClick(e) {
                e.preventDefault();
                e.stopPropagation();
                next();
            }

            function onDotClick(e) {
                var target = e.target;
                if (!target.classList.contains('emc-dot')) return;
                var idx = dots.indexOf(target);
                if (idx < 0) return;
                goToPage(idx);
            }


            /* ─── Mouse drag-to-scroll ─────────────────────── */

            function snapToNearest() {
                var scrollPos   = scrollEl.scrollLeft;
                var closest     = 0;
                var closestDist = Infinity;
                var i, dist;


                for (i = 0; i < pages.length; i++) {
                    dist = Math.abs(pages[i].scroll - scrollPos);
                    if (dist < closestDist) { closestDist = dist; closest = i; }
                }
                goToPage(closest);
            }

            function onPointerDown(e) {
                // Let touch/pen scroll natively; only the mouse needs drag.
                if (e.pointerType && e.pointerType !== 'mouse') return;
                if (typeof e.button === 'number' && e.button !== 0) return;
                // Arm a potential drag but DON'T capture the pointer yet —
                // capturing here would retarget the click to the strip and
                // break links/buttons inside the slides. Capture only once a
                // real drag starts (threshold exceeded) in onPointerMove.
                isDragging      = true;
                dragCaptured    = false;
                dragMoved       = 0;
                suppressClick   = false;
                dragPointerId   = e.pointerId;
                dragStartX      = e.clientX;
                dragStartScroll = scrollEl.scrollLeft;
            }

            function onPointerMove(e) {
                if (!isDragging) return;
                var dx = e.clientX - dragStartX;
                if (Math.abs(dx) <= DRAG_THRESHOLD) return; // still a potential click
                dragMoved = Math.abs(dx);
                if (!dragCaptured) {
                    dragCaptured = true;
                    scrollEl.classList.add('emc-dragging');
                    if (dragPointerId != null && scrollEl.setPointerCapture) {
                        try { scrollEl.setPointerCapture(dragPointerId); } catch (_) {}
                    }
                }
                e.preventDefault();
                scrollEl.scrollLeft = dragStartScroll - dx;
            }

            function onPointerUp() {
                if (!isDragging) return;
                isDragging = false;
                if (dragCaptured) {
                    scrollEl.classList.remove('emc-dragging');
                    if (dragPointerId != null && scrollEl.releasePointerCapture) {
                        try { scrollEl.releasePointerCapture(dragPointerId); } catch (_) {}
                    }
                    // A real drag: suppress the click it would otherwise fire on
                    // a card link, and settle on the nearest slide.
                    suppressClick = true;
                    snapToNearest();
                }
                dragCaptured  = false;
                dragPointerId = null;
            }

            // Capture phase so the click is swallowed before it reaches links.
            function onClickCapture(e) {
                if (suppressClick) {
                    e.preventDefault();
                    e.stopPropagation();
                    suppressClick = false;
                }
            }

            // Block the browser's native image/link drag ghost while dragging.
            function onDragStartGuard(e) { if (isDragging) e.preventDefault(); }

            if (leftArrow)     leftArrow.addEventListener('click',  onLeftClick,  false);
            if (rightArrow)    rightArrow.addEventListener('click', onRightClick, false);
            if (dotsContainer) dotsContainer.addEventListener('click', onDotClick, false);
            scrollEl.addEventListener('scroll',     onScroll, { passive: true });

            if (enableDrag) {
                scrollEl.classList.add('emc-draggable');
                scrollEl.addEventListener('pointerdown',   onPointerDown,    false);
                scrollEl.addEventListener('pointermove',   onPointerMove,    false);
                scrollEl.addEventListener('pointerup',     onPointerUp,      false);
                scrollEl.addEventListener('pointercancel', onPointerUp,      false);
                scrollEl.addEventListener('pointerleave',  onPointerUp,      false);
                scrollEl.addEventListener('click',         onClickCapture,   true);
                scrollEl.addEventListener('dragstart',     onDragStartGuard, false);
            }

            // Recompute pages when geometry may have changed: viewport resize,
            // card-count breakpoint crossing, or late-loading images shifting
            // widths. Rebuild dots only if the stop count actually changed.
            function relayout() {
                // A carousel that is currently hidden - closed tab, collapsed
                // accordion - measures zero. Recomputing against that collapses
                // every stop into one, rebuilds the dots as a single dot and
                // clamps currentPage to 0, so reopening the tab would snap the
                // strip back to the first slide. Wait until it can be measured.
                if (!scrollEl.clientWidth) return;

                var oldLen = pages.length;
                // Padding (and with it the snap landing line) moves with the
                // breakpoint: emc-m-shadow-* is phone-only and --emc-peek can
                // have a mobile override.
                leadPadCache = null;
                pages = computePages();
                if (pages.length !== oldLen) {
                    if (currentPage >= pages.length) currentPage = pages.length - 1;
                    if (currentPage < 0)             currentPage = 0;
                    buildDots();
                }
                updateUI();
            }

            updateUI();

            // Jump straight to a stop with no animation. Used when a tab is
            // reopened: the strip must already be where the user left it, not
            // be seen travelling there.
            function jumpToPage(index) {
                if (!pages.length) return;
                if (index < 0)                  index = 0;
                else if (index >= pages.length) index = pages.length - 1;
                currentPage = index;
                scrollEl.classList.add('emc-no-anim');
                scrollEl.scrollLeft = pages[currentPage].scroll;
                void scrollEl.offsetWidth;
                scrollEl.classList.remove('emc-no-anim');
                updateUI();
            }

            instances.set(el, {
                scrollEl:      scrollEl,
                getPage:       function () { return currentPage; },
                jumpToPage:    jumpToPage,
                container:     container,
                leftArrow:     leftArrow,
                rightArrow:    rightArrow,
                dotsContainer: dotsContainer,
                stripClasses:  stripClasses,
                enableDrag:    enableDrag,
                relayout:      relayout,
                handlers: {
                    onLeftClick:      onLeftClick,
                    onRightClick:     onRightClick,
                    onDotClick:       onDotClick,
                    onScroll:         onScroll,
                    onPointerDown:    onPointerDown,
                    onPointerMove:    onPointerMove,
                    onPointerUp:      onPointerUp,
                    onClickCapture:   onClickCapture,
                    onDragStartGuard: onDragStartGuard
                }
            });
            tracked.add(el);
        } catch (err) {
            if (window.console && window.console.warn) {
                console.warn('[emc] init failed', err);
            }
        }
    }

    /* ─── Destroy ──────────────────────────────────────── */

    function destroyCarousel(el) {
        if (!instances.has(el)) return;
        var inst = instances.get(el);

        try {

            if (inst.leftArrow)     inst.leftArrow.removeEventListener('click',     inst.handlers.onLeftClick,  false);
            if (inst.rightArrow)    inst.rightArrow.removeEventListener('click',    inst.handlers.onRightClick, false);
            if (inst.dotsContainer) inst.dotsContainer.removeEventListener('click', inst.handlers.onDotClick,   false);
            inst.scrollEl.removeEventListener('scroll',     inst.handlers.onScroll);

            if (inst.enableDrag) {
                inst.scrollEl.removeEventListener('pointerdown',   inst.handlers.onPointerDown,    false);
                inst.scrollEl.removeEventListener('pointermove',   inst.handlers.onPointerMove,    false);
                inst.scrollEl.removeEventListener('pointerup',     inst.handlers.onPointerUp,      false);
                inst.scrollEl.removeEventListener('pointercancel', inst.handlers.onPointerUp,      false);
                inst.scrollEl.removeEventListener('pointerleave',  inst.handlers.onPointerUp,      false);
                inst.scrollEl.removeEventListener('click',         inst.handlers.onClickCapture,   true);
                inst.scrollEl.removeEventListener('dragstart',     inst.handlers.onDragStartGuard, false);
                inst.scrollEl.classList.remove('emc-draggable', 'emc-dragging');
            }


            if (inst.container.parentNode) {
                inst.container.parentNode.insertBefore(el, inst.container);
                inst.container.remove();
            }

            inst.scrollEl.classList.remove('emc-active', 'emc-no-anim');
            if (inst.stripClasses) {
                inst.stripClasses.forEach(function (cls) {
                    inst.scrollEl.classList.remove(cls);
                });
            }
            inst.scrollEl.scrollLeft = 0;
        } catch (err) {
            if (window.console && window.console.warn) {
                console.warn('[emc] destroy failed', err);
            }
        }

        instances.delete(el);
        tracked.delete(el);
    }

    /* ─── Evaluate all carousels ───────────────────────── */

    function evaluateAll() {
        var vw = window.innerWidth;
        var selectors = '.mobile-carousel, .carrusel-mobile, .carrusel';
        var elements = document.querySelectorAll(selectors);

        function activate(el) {
            if (instances.has(el)) {
                var inst = instances.get(el);
                if (inst.relayout) inst.relayout();
            } else {
                initCarousel(el);
            }
        }

        elements.forEach(function (el) {
            var bp = getBreakpoint(el);
            if (vw <= bp) {
                activate(el);
            } else {
                destroyCarousel(el);
            }
        });

        // Wrappers created (or discarded) just now need their tab visibility
        // restated, or a panel would flash in the wrong state until the next
        // observer tick.
        syncNestedTabs();
    }

    /* ─── Elementor nested tabs ────────────────────────── */

    // Nested tabs hide the panel of a closed tab with a DIRECT-CHILD rule:
    //   .e-n-tabs-content > .e-con:not(.e-active) { display: none }
    // Wrapping a panel in .emc-container puts a div between the two, so that
    // selector stops matching and the closed panel keeps rendering. Worse,
    // .e-n-tabs-content is a flex row: the wrapper and the other panel then sit
    // side by side and the closed one spills off the side of the screen.
    // Mirroring the panel's own e-active state onto the wrapper restores the
    // contract without depending on how Elementor writes its selector.
    //
    // Which panels are open, according to the tab BUTTONS.
    //
    // The obvious signal - e-active on the panel - cannot be trusted here.
    // Elementor's own script collects its panels with
    //     .e-n-tabs-content > .e-con
    // the same direct-child assumption as its CSS, so a panel wrapped in
    // .emc-container drops out of that list and Elementor stops maintaining
    // its class: measured on a live site, a wrapped panel still carried
    // e-active long after its tab was closed. The buttons sit in
    // .e-n-tabs-heading, which the wrapper never touches, and they keep
    // working - aria-selected says which tab is open, aria-controls says
    // which panel it owns.
    //
    // Returns null when there are no usable buttons, so callers can fall back
    // to reading e-active off the panels themselves.
    function openPanelIds() {
        var titles = document.querySelectorAll('.e-n-tab-title[aria-controls]');
        if (!titles.length) return null;
        var ids = {};
        for (var i = 0; i < titles.length; i++) {
            if (titles[i].getAttribute('aria-selected') === 'true') {
                ids[titles[i].getAttribute('aria-controls')] = true;
            }
        }
        return ids;
    }

    // Returns the instances that just came back on screen, so the caller can
    // put their scroll position back once the layout has been recomputed.
    function syncNestedTabs() {
        var openIds = openPanelIds();
        var wrappers = document.querySelectorAll('.e-n-tabs-content > .emc-container');
        var restore  = [];
        for (var i = 0; i < wrappers.length; i++) {
            var wrap  = wrappers[i];
            var panel = wrap.querySelector(':scope > .e-con');
            if (!panel) continue;

            var open      = (openIds && panel.id) ? !!openIds[panel.id]
                                                  : panel.classList.contains('e-active');
            var wasHidden = wrap.classList.contains('emc-tab-hidden');
            var inst      = instances.get(panel);

            if (!open) {
                // Save the PAGE, not scrollLeft. By the time anything can read
                // pixels the number is already wrong: opening the other tab
                // makes both panels flex items of .e-n-tabs-content, this strip
                // narrows, and the browser clamps scrollLeft to the smaller
                // scroll range (measured: 624 -> 377 -> 0). The page index
                // survives all of that. Hence also why this runs straight from
                // the observer instead of inside its debounce.
                if (!wasHidden && inst) inst.savedPage = inst.getPage();
                wrap.classList.add('emc-tab-hidden');
            } else {
                wrap.classList.remove('emc-tab-hidden');
                if (wasHidden && inst && inst.savedPage != null) restore.push(inst);
            }
        }
        return restore;
    }

    function restoreTabScroll(list) {
        for (var i = 0; i < list.length; i++) {
            list[i].jumpToPage(list[i].savedPage);
        }
    }

    // Which panels are open, as a string. The observer fires on our own class
    // writes as much as on a real tab switch, and only a real switch changes
    // this — so comparing it is what keeps sync -> evaluate -> sync from
    // running forever.
    function tabSignature() {
        var sig    = [];
        var titles = document.querySelectorAll('.e-n-tab-title[aria-controls]');
        for (var i = 0; i < titles.length; i++) {
            sig.push(titles[i].getAttribute('aria-controls') +
                     (titles[i].getAttribute('aria-selected') === 'true' ? '+' : '-'));
        }
        // No buttons: fall back to the panels, same source openPanelIds() falls
        // back to, so the signature always tracks whatever drives the sync.
        if (!titles.length) {
            var panels = document.querySelectorAll(
                '.e-n-tabs-content > .e-con, .e-n-tabs-content > .emc-container > .e-con'
            );
            for (var j = 0; j < panels.length; j++) {
                sig.push((panels[j].id || j) + (panels[j].classList.contains('e-active') ? '+' : '-'));
            }
        }
        return sig.join();
    }
    var lastTabSignature = '';

    // Elementor toggles e-active on the panels themselves, so one observer per
    // tabs widget is enough. Scoped to .e-n-tabs-content rather than the whole
    // document: class attributes churn constantly on an Elementor page.
    function watchNestedTabs() {
        // The whole widget, not just .e-n-tabs-content: the state that matters
        // now lives on the buttons in .e-n-tabs-heading, a sibling of it.
        var widgets = document.querySelectorAll('.e-n-tabs');
        if (!widgets.length || !window.MutationObserver) return;

        var timer = null;
        var pending = [];
        var obs = new MutationObserver(function () {
            // Synchronous on purpose: the scroll position of the tab being
            // closed has to be recorded before the browser reflows the panels
            // and clamps it. Only the expensive half is debounced.
            var sig = tabSignature();
            if (sig === lastTabSignature) return; // our own writes, not a switch
            lastTabSignature = sig;
            pending = pending.concat(syncNestedTabs());

            clearTimeout(timer);
            timer = setTimeout(function () {
                var restore = pending;
                pending = [];
                // The tab that just opened may hold a carousel that never
                // initialised: while its panel was hidden every child measured
                // zero, getSlides() returned nothing and initCarousel bailed
                // out on slides.length <= 1. This is the first moment it can be
                // measured, and nothing else would retry — the other entry
                // points are page load and window resize.
                evaluateAll();
                restoreTabScroll(restore);
            }, 50);
        });
        for (var i = 0; i < widgets.length; i++) {
            obs.observe(widgets[i], {
                attributes: true,
                attributeFilter: ['class', 'aria-selected'],
                subtree: true
            });
        }
        lastTabSignature = tabSignature();
    }

    /* ─── Bootstrap ────────────────────────────────────── */

    var resizeTimer;
    window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(evaluateAll, 250);
    });

    function bootstrap() {
        evaluateAll();
        setTimeout(evaluateAll, 500);
        setTimeout(evaluateAll, 1500);
        // After the first pass, so the wrappers the observer watches for exist.
        watchNestedTabs();
    }


    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrap);
    } else {
        bootstrap();
    }

})();
