# Antigravity Extensions

Enterprise extensions, telemetry pipelines, and integrations for **Google Antigravity** across Gemini Enterprise and Vertex AI Agent Platform.

> [!NOTE]
> This is not an officially supported Google product. The modules and guides in this repository are community reference implementations provided under the Apache 2.0 license.

---

## Modules and Architecture

* **[`ge-app-telemetry/`](ge-app-telemetry/):** Telemetry, data pipeline, and observability for Antigravity with Gemini Enterprise (GE App). **Start with its [README](ge-app-telemetry/README.md).**
  * Scope: **Cloud Logging → BigQuery**. A Log Router sink writes into a locked RAW dataset (`ge_app_agy_raw`), deployed with [`deploy.sh`](ge-app-telemetry/deploy.sh) or [`terraform/`](ge-app-telemetry/terraform/).
  * [`views/`](ge-app-telemetry/views/): Authorized views in `ge_app_agy_telemetry` that never return prompt text.
  * [`dashboards/local-web/`](ge-app-telemetry/dashboards/local-web/): Local web dashboard over the views.
* **[`agy-local-telemetry/`](agy-local-telemetry/):** On-device token usage, prompt-cache efficiency, and estimated list USD for AGY 2.0 (Hub), agy CLI, and IDE conversations, read from Antigravity's local files. An Antigravity plugin: a command, a local web page with browser-level rate overrides, an AGY 2.0 Hub side pane and sidebar panel, and a skill. Install by asking agy (it follows [`INSTALL.md`](agy-local-telemetry/INSTALL.md)) or with `agy plugin install`. **Start with its [README](agy-local-telemetry/README.md).**
* **[Governance guide](docs/gemini_enterprise_antigravity_governance_guide.md):** End-to-end implementation guide for Gemini Enterprise administrators: compliance logging settings, the telemetry design behind `ge-app-telemetry`, reporting, and a reference design for restricting Antigravity per user (custom roles and an optional daily-limit job) without removing Gemini Enterprise search and chat.
* *(Upcoming)* **`geap-paygo-telemetry/`:** Telemetry pipeline for Antigravity used via standalone Agent Platform (GEAP / Vertex AI) consumption.

---

## Quickstart

To deploy the Gemini Enterprise Antigravity telemetry pipeline:
```bash
cd ge-app-telemetry
./deploy.sh
```
See the [ge-app-telemetry README](ge-app-telemetry/README.md) for the full guide.

## License

Copyright 2026 Google LLC. Licensed under the [Apache License, Version 2.0](LICENSE).
