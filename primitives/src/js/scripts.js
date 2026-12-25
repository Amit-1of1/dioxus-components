// PATCH(rust-ui): the primitives' page scripts, in one file, so that no script is ever built
// from a string on the web.
//
// Each entry gets a `dioxus` object with `send(value)` and `await recv()`, the same as a
// `document::eval` script. On the web (wasm) `src/script.rs` imports this file as an ES module
// through wasm-bindgen and calls `run`, so a Content-Security-Policy without 'unsafe-eval'
// allows it. In desktop webviews it is still run through `document::eval` (the `export`
// keywords are taken out first). Keep the file free of other `export ` words.

export const scripts = {
  // Calls back on every press of one key anywhere on the page, until told to stop.
  keydown: async (dioxus) => {
    let targetKey = await dioxus.recv();
    function listener(event) {
      if (event.key === targetKey) {
        event.preventDefault();
        dioxus.send(true);
      }
    }
    document.addEventListener("keydown", listener);
    await dioxus.recv();
    document.removeEventListener("keydown", listener);
  },

  // Calls back when a pointer press or focus lands outside the element with the given id.
  outsideDismiss: async (dioxus) => {
    const id = await dioxus.recv();
    const f = (e) => {
      const root = document.getElementById(id);
      if (root && !root.contains(e.target)) dioxus.send(true);
    };
    document.addEventListener("pointerdown", f, true);
    document.addEventListener("focusin", f, true);
    await dioxus.recv();
    document.removeEventListener("pointerdown", f, true);
    document.removeEventListener("focusin", f, true);
  },

  // Answers once the element's running animations (its exit animation) have finished.
  animationsFinished: async (dioxus) => {
    const id = await dioxus.recv();
    const element = document.getElementById(id);
    if (element && element.getAnimations().length > 0) {
      Promise.all(
        element.getAnimations().map((animation) => animation.finished.catch(() => {})),
      ).then(() => {
        dioxus.send(true);
      });
    } else {
      dioxus.send(true);
    }
  },

  // Starts or removes the focus trap of a dialog (window.createFocusTrap, src/js/focus-trap.js).
  // The open message can arrive before the dialog is rendered, so wait a few frames for it,
  // and give up if a close came in meanwhile.
  focusTrap: async (dioxus) => {
    let id = await dioxus.recv();
    let is_open = await dioxus.recv();
    const wanted = (window.__atollTrapWanted ??= {});
    wanted[id] = is_open;
    let dialog = document.getElementById(id);
    for (let frame = 0; is_open && !dialog && frame < 30; frame++) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      dialog = document.getElementById(id);
    }
    for (let frame = 0; is_open && !window.createFocusTrap && frame < 60; frame++) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    if (is_open && wanted[id] && dialog && window.createFocusTrap) {
      dialog.trap = window.createFocusTrap(dialog);
    }
    if (!is_open && dialog && dialog.trap) {
      dialog.trap.remove();
      dialog.trap = null;
    }
  },

  // Reports a virtual list's scroll position and viewport height as they change.
  virtualListScroll: async (dioxus) => {
    const container = document.getElementById(await dioxus.recv());
    if (!container) return;

    let scrollEndTimer = null;
    let lastOffset = null;
    let lastViewport = null;
    let lastIsScrolling = null;

    function publish(isScrolling) {
      const scroll = Math.round(container.scrollTop);
      const viewport = Math.min(container.clientHeight, window.innerHeight) || 600;
      // Deduplicate only if the full scroll state is unchanged.
      if (
        scroll === lastOffset &&
        viewport === lastViewport &&
        isScrolling === lastIsScrolling
      ) {
        return;
      }
      lastOffset = scroll;
      lastViewport = viewport;
      lastIsScrolling = isScrolling;
      dioxus.send({
        offset: scroll,
        viewport: viewport,
        isScrolling: isScrolling,
      });
    }

    function onScroll() {
      // Clear any pending scroll-end detection
      if (scrollEndTimer !== null) {
        clearTimeout(scrollEndTimer);
      }

      // Send scroll event immediately (no RAF batching)
      // This ensures Rust receives the event before the next render
      publish(true);

      // Debounce scroll-end detection. Firefox in CI can take long
      // enough between scroll events and measurement reads that a
      // shorter timeout unfreezes the scroll canvas mid-scroll.
      scrollEndTimer = setTimeout(() => {
        scrollEndTimer = null;
        publish(false);
      }, 600);
    }

    // Initial publish
    publish(false);

    const onResize = () => publish(false);
    container.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });

    await dioxus.recv();
    if (scrollEndTimer !== null) clearTimeout(scrollEndTimer);
    container.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onResize);
  },

  // Sets a virtual list's scroll position.
  setScrollTop: async (dioxus) => {
    const id = await dioxus.recv();
    const targetScroll = await dioxus.recv();
    const container = document.getElementById(id);
    if (container) {
      container.scrollTop = targetScroll;
    }
  },

  // `position: fixed` needs layout-viewport coords; see `visual_viewport_offset`.
  visualViewportOffset: async (dioxus) => {
    const vv = window.visualViewport;
    const ua = navigator.userAgent;
    const isWebKit = ua.includes("AppleWebKit") && !ua.includes("Chrome");
    dioxus.send(isWebKit ? [vv ? vv.offsetLeft : 0, vv ? vv.offsetTop : 0] : [0, 0]);
  },

  // Blocks wheel and touch scrolling outside the element with the given id, until told to stop.
  blockScrollOutside: async (dioxus) => {
    const id = await dioxus.recv();
    const f = (e) => {
      const r = document.getElementById(id);
      if (!r || !r.contains(e.target)) e.preventDefault();
    };
    window.addEventListener("wheel", f, { capture: true, passive: false });
    window.addEventListener("touchmove", f, { capture: true, passive: false });
    await dioxus.recv();
    window.removeEventListener("wheel", f, true);
    window.removeEventListener("touchmove", f, true);
  },

  // Says whether an image already finished loading (cached loads can beat the load event).
  imageState: async (dioxus) => {
    const imageId = await dioxus.recv();
    const expectedSrc = await dioxus.recv();
    const image = document.getElementById(imageId);

    const matchesExpectedSrc =
      image &&
      (image.getAttribute("src") === expectedSrc ||
        image.currentSrc === expectedSrc ||
        image.src === expectedSrc);

    if (!matchesExpectedSrc || !image.complete) {
      dioxus.send("pending");
    } else {
      dioxus.send(image.naturalWidth > 0 ? "loaded" : "error");
    }
  },

  // Reports every pointer press, move and release on the page. clientX/clientY (not
  // pageX/pageY) must match element handlers that store `evt.client_coordinates()` and
  // viewport-relative rects from getBoundingClientRect.
  pointers: async (dioxus) => {
    window.addEventListener("pointerdown", (e) => {
      dioxus.send(["down", [e.pointerId, e.clientX, e.clientY]]);
    });
    window.addEventListener("pointermove", (e) => {
      dioxus.send(["move", [e.pointerId, e.clientX, e.clientY]]);
    });
    window.addEventListener("pointerup", (e) => {
      dioxus.send(["up", [e.pointerId, e.clientX, e.clientY]]);
    });
    window.addEventListener("pointercancel", (e) => {
      dioxus.send(["up", [e.pointerId, e.clientX, e.clientY]]);
    });
  },

  // Sets a hidden checkbox input's checked and indeterminate states.
  checkboxState: async (dioxus) => {
    let id = await dioxus.recv();
    let action = await dioxus.recv();
    let input = document.getElementById(id);
    if (!input) return;

    switch (action) {
      case "checked":
        input.checked = true;
        input.indeterminate = false;
        break;
      case "indeterminate":
        input.indeterminate = true;
        input.checked = true;
        break;
      case "unchecked":
        input.checked = false;
        input.indeterminate = false;
        break;
    }
  },

  // Lets a drag-and-drop list accept a drop anywhere on the page; answers "drop" or "end".
  documentDrop: async (dioxus) => {
    function cleanup() {
      document.removeEventListener("dragover", onDragOver, true);
      document.removeEventListener("drop", onDrop, true);
      document.removeEventListener("dragend", onDragEnd, true);
    }

    function onDragOver(event) {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
    }

    function onDrop(event) {
      event.preventDefault();
      dioxus.send("drop");
      cleanup();
    }

    function onDragEnd() {
      dioxus.send("end");
      cleanup();
    }

    document.addEventListener("dragover", onDragOver, true);
    document.addEventListener("drop", onDrop, true);
    document.addEventListener("dragend", onDragEnd, true);

    await dioxus.recv();
    cleanup();
  },
};

// Runs `scripts[name]` with a channel to Rust. `toRust` gets each value sent, as JSON text.
// The channel stays open after the script returns, because listeners it added keep sending
// (`pointers`). Returns the function that hands a value (already parsed from JSON) to the
// script's `recv`; its `close()` stops all further sends, and Rust calls it before it frees
// `toRust`.
export function run(name, toRust) {
  const queue = [];
  const waiters = [];
  let closed = false;
  const dioxus = {
    send: (value) => {
      if (!closed) toRust(JSON.stringify(value === undefined ? null : value));
    },
    recv: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift())
        : new Promise((resolve) => waiters.push(resolve)),
  };
  const push = (value) => {
    const waiter = waiters.shift();
    if (waiter) waiter(value);
    else queue.push(value);
  };
  push.close = () => {
    closed = true;
  };
  Promise.resolve()
    .then(() => scripts[name](dioxus))
    .catch((error) => console.error(`atoll-primitives script ${name}:`, error));
  return push;
}
