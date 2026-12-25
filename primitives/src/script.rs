//! PATCH(rust-ui): page scripts that also run under a strict Content-Security-Policy.
//!
//! `document::eval` turns a string into a `Function`, which a policy without `'unsafe-eval'`
//! forbids; on the web Dioxus then aborts the whole app. The primitives' scripts live in
//! `src/js/scripts.js` instead. On the web that file is imported as an ES module (wasm-bindgen
//! serves it next to the app, so `script-src 'self'` covers it) and no string is ever
//! compiled. Elsewhere (desktop webviews, dioxus-native) the same file goes through
//! `document::eval`, exactly as before.
//!
//! [`run`] returns a [`Script`] with the `send`/`recv` calls of [`document::Eval`].

#[cfg(not(target_arch = "wasm32"))]
use dioxus::prelude::*;
use serde::{de::DeserializeOwned, Serialize};

/// `src/js/scripts.js`, one source for every target.
#[cfg(any(not(target_arch = "wasm32"), test))]
const SOURCE: &str = include_str!("js/scripts.js");

/// The code `document::eval` runs for one entry of `scripts.js`.
#[cfg(any(not(target_arch = "wasm32"), test))]
fn eval_code(name: &str) -> String {
    let body = SOURCE
        .replace("export const scripts", "const scripts")
        .replace("export function run", "function run");
    format!("{body}\nreturn await scripts[{name:?}](dioxus);")
}

/// A running entry of `scripts.js`: send it values, receive what it sends back.
#[derive(Clone)]
pub(crate) struct Script {
    #[cfg(not(target_arch = "wasm32"))]
    eval: document::Eval,
    #[cfg(target_arch = "wasm32")]
    inner: std::rc::Rc<web::Channel>,
}

/// Start the entry `name` of `scripts.js`.
pub(crate) fn run(name: &'static str) -> Script {
    #[cfg(not(target_arch = "wasm32"))]
    {
        Script {
            eval: document::eval(&eval_code(name)),
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        Script {
            inner: std::rc::Rc::new(web::Channel::start(name)),
        }
    }
}

impl Script {
    /// Hand a value to the script's next `await dioxus.recv()`.
    pub(crate) fn send(&self, value: impl Serialize) -> Result<(), ()> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.eval.send(value).map_err(|_| ())
        }
        #[cfg(target_arch = "wasm32")]
        {
            self.inner.send(value)
        }
    }

    /// The next value the script sent with `dioxus.send`.
    pub(crate) async fn recv<T: DeserializeOwned>(&self) -> Result<T, ()> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut eval = self.eval;
            eval.recv::<T>().await.map_err(|_| ())
        }
        #[cfg(target_arch = "wasm32")]
        {
            self.inner.recv().await
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod web {
    use futures_channel::mpsc::{unbounded, UnboundedReceiver};
    use futures_util::StreamExt;
    use serde::{de::DeserializeOwned, Serialize};
    use std::cell::RefCell;
    use wasm_bindgen::prelude::*;
    use wasm_bindgen::JsCast;

    #[wasm_bindgen(module = "/src/js/scripts.js")]
    extern "C" {
        /// Starts `scripts[name]`; returns the function that feeds its `recv`.
        #[wasm_bindgen(js_name = run)]
        fn run_script(name: &str, to_rust: &Closure<dyn FnMut(String)>) -> js_sys::Function;
    }

    pub(super) struct Channel {
        push: js_sys::Function,
        received: RefCell<UnboundedReceiver<String>>,
        // Called by the script for every `dioxus.send`; must live as long as the channel.
        _to_rust: Closure<dyn FnMut(String)>,
    }

    impl Channel {
        pub(super) fn start(name: &str) -> Self {
            let (sender, received) = unbounded();
            let to_rust = Closure::<dyn FnMut(String)>::new(move |json: String| {
                let _ = sender.unbounded_send(json);
            });
            let push = run_script(name, &to_rust);
            Channel {
                push,
                received: RefCell::new(received),
                _to_rust: to_rust,
            }
        }

        pub(super) fn send(&self, value: impl Serialize) -> Result<(), ()> {
            let json = serde_json::to_string(&value).map_err(|_| ())?;
            let value = js_sys::JSON::parse(&json).map_err(|_| ())?;
            self.push
                .call1(&JsValue::NULL, &value)
                .map(|_| ())
                .map_err(|_| ())
        }

        pub(super) async fn recv<T: DeserializeOwned>(&self) -> Result<T, ()> {
            // The borrow is never held across an await point.
            let json = std::future::poll_fn(|cx| self.received.borrow_mut().poll_next_unpin(cx))
                .await
                .ok_or(())?;
            serde_json::from_str(&json).map_err(|_| ())
        }
    }

    impl Drop for Channel {
        // Listeners the script added may still fire (a scroll, a pointer move). Close the
        // channel on the JavaScript side first, so they never call the freed `to_rust`.
        fn drop(&mut self) {
            let close = js_sys::Reflect::get(&self.push, &JsValue::from_str("close"));
            if let Some(close) = close
                .ok()
                .and_then(|c| c.dyn_into::<js_sys::Function>().ok())
            {
                let _ = close.call0(&JsValue::NULL);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every name the Rust code runs must be an entry of `scripts.js`.
    #[test]
    fn every_script_name_exists() {
        let names = [
            "keydown",
            "outsideDismiss",
            "animationsFinished",
            "focusTrap",
            "virtualListScroll",
            "setScrollTop",
            "visualViewportOffset",
            "blockScrollOutside",
            "imageState",
            "pointers",
            "checkboxState",
            "documentDrop",
        ];
        for name in names {
            assert!(
                SOURCE.contains(&format!("\n  {name}: async (dioxus) => {{")),
                "scripts.js has no entry `{name}`"
            );
        }
        // And every `run("...")` call in the crate names one of them.
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
        let mut stack = vec![std::path::PathBuf::from(dir)];
        while let Some(path) = stack.pop() {
            if path.is_dir() {
                stack.extend(std::fs::read_dir(&path).unwrap().map(|e| e.unwrap().path()));
                continue;
            }
            if path.extension().map_or(true, |e| e != "rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            for part in text.split("script::run(\"").skip(1) {
                let name = part.split('"').next().unwrap();
                assert!(
                    names.contains(&name),
                    "{path:?} runs unknown script `{name}`"
                );
            }
        }
    }

    /// The desktop code has no `export` left and ends by running the entry.
    #[test]
    fn eval_code_is_a_function_body() {
        let code = eval_code("keydown");
        assert!(!code.contains("export const") && !code.contains("export function"));
        assert!(code.ends_with("return await scripts[\"keydown\"](dioxus);"));
    }

    /// No primitive builds a script from a string any more: `document::eval` appears only here
    /// and in `no_script` (the probe for renderers without scripts, never used on the web).
    #[test]
    fn no_eval_outside_this_module() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
        let mut stack = vec![std::path::PathBuf::from(dir)];
        while let Some(path) = stack.pop() {
            if path.is_dir() {
                stack.extend(std::fs::read_dir(&path).unwrap().map(|e| e.unwrap().path()));
                continue;
            }
            let file = path.file_name().unwrap().to_string_lossy().to_string();
            if path.extension().map_or(true, |e| e != "rs") || file == "script.rs" {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            for (n, line) in text.lines().enumerate() {
                let code = line.split("//").next().unwrap();
                let calls_eval = code.contains("document::eval(") || code.contains(" eval(");
                if calls_eval && file != "no_script.rs" {
                    panic!("{file}:{}: use script::run instead of eval: {line}", n + 1);
                }
            }
        }
    }
}
