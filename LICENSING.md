# Licensing

This package is original work licensed under the MIT License in
[`LICENSE`](./LICENSE).

It installs DSH-side governance and registers the context-mode tools in-process
by importing this package's pinned `context-mode@2.2.21` dependency at runtime. No
third-party engine is vendored here, so no additional engine license applies
to this package; the engine remains under its own upstream license.

The bundled skills in `skills/` and the adapter sources in `src/` are all
covered by the MIT grant above.