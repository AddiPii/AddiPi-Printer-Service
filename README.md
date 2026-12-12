# AddiPi Printer Service

[EN]


AddiPi Printer Service is a lightweight microservice responsible for managing and executing print jobs. It supports scheduling jobs, storing them in Azure Cosmos DB, and sending start commands to devices via Azure IoT Hub (MQTT). It also exposes a simple HTTP server with health and basic management endpoints.

> A service that handles print jobs: reads scheduled jobs from Cosmos DB, sends commands to devices via Azure IoT, and provides a simple HTTP health/management API.

This document describes the AddiPi Printer Service — a small microservice that schedules and executes print jobs for networked printers (or printers controlled by devices such as Raspberry Pi). The service reads scheduled jobs from Azure Cosmos DB, updates job status, and triggers device actions via Azure IoT Hub.

This README provides a comprehensive overview of the project, including architecture, environment variables, local development, Docker and Docker Compose usage, scheduling behavior, Cosmos/IoT integration details, troubleshooting, testing and recommended next steps.

## Table of contents

- Project overview
- Architecture and components
- Environment variables
- Local development
- Build and production run
- Docker and Compose
- Monorepo orchestration
- Scheduling and date handling
- Integration with Azure IoT Hub
- Logging, errors and retries
- Troubleshooting
- Testing and CI
- Security and production recommendations
- Contributing
- License

## Project overview

- Purpose: manage print job lifecycle in Cosmos DB, verify printer readiness before starting jobs, invoke device Direct Methods (`startPrint`, `cancelPrint`, `getStatus`, `setLight`, `connectPrinter`) via Azure IoT Hub, consume real-time device telemetry, monitor print stalls, and send localized email/webhook notifications.
- Stack: TypeScript, Node.js, Express, Azure Cosmos DB, Azure IoT Hub & Event Hubs SDKs, Nodemailer, Docker.

## Architecture and components

- `src/` — main service code (Express REST API, background monitors, Cosmos DB, and IoT Hub integrations):
  - `controllers/printerController.ts` & `routes/printerRoutes.ts` — REST endpoints for job management, readiness confirmation, printer status, preview light control, manual OctoPrint connection, and dashboard metrics.
  - `services/startScheludedJobs.ts` — cron scheduler moving due jobs to `waiting_for_printer_ready` when the printer queue is free.
  - `services/printerReadinessMonitor.ts` — sends readiness reminders (`60m`, `3h`, `12h`) and marks unconfirmed jobs as `delayed` / auto-cancelled.
  - `services/telemetryListener.ts` — listens to IoT Hub D2C telemetry (`print_started`, `print_progress`, `print_completed`, `print_failed`, `print_cancelled`), updates job progress in Cosmos DB, and dispatches completion/failure emails.
  - `services/printStallMonitor.ts` — detects stalled active prints (e.g. filament runout / cooled nozzle with heated bed, paused state in OctoPrint, offline/error printer state, unreachable agent, or >15 minutes without progress change) and triggers alerts.
  - `services/printerStatusCache.ts` — on-demand in-memory printer status cache that starts background IoT Hub `getStatus` polling only when active browser viewers are connected, automatically sleeps after viewer inactivity, deduplicates concurrent requests, and updates instantly on user actions and incoming D2C telemetry.
  - `services/alertMailService.ts` — sends localized (PL/EN) email notifications and webhook payloads.
- Cosmos DB client: `@azure/cosmos` (database `addipi`, container `jobs` by default).
- IoT communication:
  - `azure-iothub` for service-side operations (invoking device Direct Methods)
  - `@azure/event-hubs` for consuming IoT Hub device telemetry
  - `azure-iot-device` / `azure-iot-device-mqtt` for device simulator utilities

## Environment variables

Required variables:

- `IOT_HUB_SERVICE_CS` — Azure IoT Hub service connection string used to invoke Direct Methods on the Raspberry Pi agent.
- `IOT_HUB_EVENT_HUB_CS` — Event Hub-compatible IoT Hub endpoint connection string used by `TelemetryListener`.
- `COSMOS_ENDPOINT` — Cosmos DB endpoint, e.g. `https://<account>.documents.azure.com:443/`
- `COSMOS_KEY` — primary key for Cosmos DB

Optional variables:

- `PRINTER_PORT` — HTTP port (default: `3050`)
- `AUTH_SERVICE_URL` — Auth Service base URL for JWT verification (default: `http://host.docker.internal:3001`)
- `FRONTEND_URL` — Frontend base URL used in email notification links (default: `http://localhost:5173`)
- `EMAIL_USER` & `EMAIL_PASSWORD` — SMTP credentials for sending print readiness, stall, completion, and failure emails
- `ADMIN_EMAIL` / `ADMIN_ALERT_EMAILS` — comma-separated list of administrator email addresses receiving operational alerts
- `ALERT_WEBHOOK_URL` — optional webhook URL for stall and error notifications
- `STATUS_POLL_INTERVAL_MS` — background IoT Hub `getStatus` polling interval while viewers are active (default: `15000`)
- `STATUS_IDLE_TIMEOUT_MS` — viewer inactivity timeout before background IoT Hub polling pauses (default: `30000`)
- `STATUS_ERROR_COOLDOWN_MS` — cooldown duration for cached device/IoT Hub errors (default: `15000`)

Notes:

- `process.env` values are strings; convert and validate (e.g. port to number) before use.
- Use a secrets store (Azure Key Vault, GitHub Secrets) for production.

## Local development

Prerequisites: Node.js 18+ (or later LTS), npm.

Install dependencies:

```powershell
npm install
```

Start in development (hot reload):

```powershell
npm run dev
```

### REST API Endpoints

- `GET /` & `GET /printer/health` — returns `{ ok: true, time: "YYYYMMDD_HHMMSS" }`
- `GET /printer/jobs` — list print jobs (query params: `status`, `limit`, `offset`)
- `GET /printer/jobs/:jobId` — get details of a specific job (`requireAuth`)
- `GET /printer/jobs/:jobId/progress` — live progress and stall diagnostics (`isStalled`, `stallReason`, `stallDetails`)
- `POST /printer/jobs/:jobId/confirm-ready` — confirm clean bed & filament readiness and trigger `startPrint` on the device (`requireAuth`, job owner or admin)
- `POST /printer/jobs/:jobId/cancel` — cancel scheduled or active job (`requireAuth`, job owner or admin; invokes `cancelPrint` if printing)
- `POST /printer/jobs/:jobId/retry` — reset a `failed` or `cancelled` job back to `pending` (`requireAuth`)
- `DELETE /printer/jobs/:jobId` — delete a finished/cancelled job (`requireAuth` + `requireAdmin`)
- `GET /printer/status` — live printer status (`printerState`, `isConnected`, `isConnecting`, `connectionState`, `lightOn`, `temperature`, `progress`) via `getStatus` Direct Method
- `POST /printer/light` — toggle or set GPIO camera preview LED light via `setLight` Direct Method (`requireAuth`)
- `POST /printer/connect` — force OctoPrint ↔ printer serial connection via `connectPrinter` Direct Method (`requireAuth`)
- `GET /printer/metrics` — aggregated job counts (`queued`, `printing`, `waitingForReady`, `delayed`, `completed`, `failed`, `cancelled`, `failed24h`, `total`)

## Build and production run

Compile TypeScript:

```powershell
npm run build
```

Run compiled code:

```powershell
node dist/index.js
```

The `start` script runs compilation and then executes the compiled artifact.

## Docker

Build the multi-stage image:

```powershell
docker build -t addipi-printer-service .
```

Run with `.env` file:

```powershell
docker run --rm --env-file .env -p 3050:3050 addipi-printer-service
```

If you have native dependency build issues on Alpine, the builder uses Debian-slim to improve compatibility. Add build tools (`build-essential`, `python3`) in the builder stage if needed.

### Service-level Docker Compose

From the service folder (`AddiPi-Printer-Service`):

```powershell
docker compose up --build
```

### Monorepo top-level Compose

If the repository contains multiple services (e.g. `AddiPi-Printer-Service`, `AddiPi-Files-Service`, `AddiPi-Queue-Service`), a top-level `docker-compose.yml` orchestrates all services. Paths in the compose file are relative to the compose file location — if you move the compose file, update the `build.context` references.

## Scheduling, readiness confirmation, and stall monitoring

- The scheduler runs every minute and moves the next due `pending` / `scheduled` job (`scheduledAt <= now` or immediate) into `waiting_for_printer_ready` when no other job is currently printing or waiting.
- Once the user or admin confirms printer readiness (`POST /printer/jobs/:jobId/confirm-ready`), the job transitions to `printing` and `startPrint` is invoked on the Raspberry Pi agent.
- While a job is `printing`, `printStallMonitor` periodically checks telemetry freshness and live device status (`getStatus`) to detect filament runouts, pauses, or connection drops and notifies the user and admins.
- The service accepts `scheduledAt` in flexible ISO formats such as `2025-11-26T16:50` (without seconds).

## Integration with Azure IoT Hub

- Uses `azure-iothub` (`ServiceClient.invokeDeviceMethod`) to invoke Direct Methods on the Raspberry Pi agent: `startPrint`, `cancelPrint`, `getStatus`, `setLight`, and `connectPrinter`.
- Uses `@azure/event-hubs` (`EventHubConsumerClient`) to process real-time telemetry events emitted by the agent.

## Logging, errors and retries

- The service uses console logs for visibility. In production, redirect logs to a centralized store.
- When invoking device methods, implement retry/backoff to handle transient network issues. Failed jobs are marked as `failed` in Cosmos DB.

## Troubleshooting

- `Message is not a constructor` — caused by mismatched exports in `azure-iot-device`. The repo includes defensive exports resolution; if you still see the error, collect export keys and we can adapt imports.
- ESM warning: `Reparsing as ES module because module syntax was detected` — fix by either enabling ESM in `package.json` (`"type": "module"`) and adjusting `tsconfig`, or compile to CommonJS and run in CJS mode (current Docker builds to CommonJS by default).

If Docker build fails due to native dependencies, ensure the builder image includes build tools (the provided builder uses Debian-slim; you can add `build-essential`/`python3` if native modules require compilation).

## Testing and CI

- Write unit tests mocking Cosmos (or use in-memory emulator) and IoT Hub. Use `nock` or dependency injection for the Azure SDK calls.
- CI pipeline should run lint, tests, build, then optionally build Docker images and run smoke tests.

## Security & production recommendations

- Store secrets in Key Vault or CI secret storage. Do not commit `.env`.
- Use least-privilege credentials and rotate keys regularly.
- Add readiness/liveness probes and graceful shutdown.

## Contributing

Contributions are welcome. Ideas:

- Expand REST API for job CRUD and control endpoints.
- Add authentication and role-based access control.
- Add unit/integration tests and CI workflows.
- Improve logging and monitoring.

Please open issues or PRs for suggested changes.

## License

The project currently uses the ISC license in `package.json`. Add a `LICENSE` file if needed.

---

If you want, I can also:

- add `docker-compose.dev.yml` for hot-reload and bind mounts,
- add example `curl` commands for endpoints,
- add `CONTRIBUTING.md` with PR guidelines.


[PL]
AddiPi Printer Service to lekka mikro-usługa odpowiedzialna za zarządzanie i wykonywanie zadań drukowania. Obsługuje harmonogram zadań, przechowywanie ich w Azure Cosmos DB oraz wysyłanie poleceń startu do urządzeń przez Azure IoT Hub (MQTT). Udostępnia także prosty serwer HTTP z endpointami zdrowia i podstawowej administracji.

> Usługa obsługująca zadania drukowania: odczytuje zaplanowane zadania z Cosmos DB, wysyła polecenia do urządzeń przez Azure IoT i udostępnia prosty API health/management.

Dokument ten opisuje AddiPi Printer Service — małą mikro-usługę, która planuje i wykonuje zadania drukowania dla sieciowych drukarek (lub urządzeń sterujących drukarkami, np. Raspberry Pi). Usługa odczytuje zaplanowane zadania z Azure Cosmos DB, aktualizuje ich status i wywołuje akcje na urządzeniach poprzez Azure IoT Hub.

Poniższy README zawiera kompleksowy przegląd projektu, w tym architekturę, zmienne środowiskowe, uruchamianie lokalne, użycie Dockera i Docker Compose, zachowanie harmonogramu, integrację z Cosmos/IoT, wskazówki rozwiązywania problemów, testowanie i rekomendacje produkcyjne.

## Spis treści

- Przegląd projektu
- Architektura i składniki
- Zmienne środowiskowe
- Rozwój lokalny
- Budowanie i uruchomienie produkcyjne
- Docker i Compose
- Orkiestracja w monorepo
- Harmonogram i obsługa dat
- Integracja z Azure IoT Hub
- Logowanie, błędy i retry
- Rozwiązywanie problemów
- Testy i CI
- Bezpieczeństwo i rekomendacje produkcyjne
- Wkład (Contributing)
- Licencja

## Przegląd projektu

- Cel: zarządzanie cyklem życia zadań drukowania w Cosmos DB, weryfikacja gotowości drukarki przed startem wydruku, wywoływanie Direct Methods na urządzeniu (`startPrint`, `cancelPrint`, `getStatus`, `setLight`, `connectPrinter`) przez Azure IoT Hub, odbieranie telemetrii w czasie rzeczywistym, wykrywanie zatrzymań druku (stall monitoring) oraz wysyłanie powiadomień e-mail/webhook.
- Stos technologiczny: TypeScript, Node.js, Express, Azure Cosmos DB, SDK Azure IoT Hub i Event Hubs, Nodemailer, Docker.

## Architektura i składniki

- `src/` — główny kod usługi (REST API Express, monitory w tle, integracje z Cosmos DB i IoT Hub):
  - `controllers/printerController.ts` oraz `routes/printerRoutes.ts` — endpointy REST do zarządzania zadaniami, potwierdzania gotowości stołu, pobierania statusu drukarki, sterowania oświetleniem LED, wymuszania połączenia z drukarką w OctoPrincie oraz pobierania metryk.
  - `services/startScheludedJobs.ts` — harmonogram cron przenoszący zadania do stanu `waiting_for_printer_ready`, gdy drukarka jest wolna.
  - `services/printerReadinessMonitor.ts` — wysyła przypomnienia o potwierdzeniu gotowości (`60m`, `3h`, `12h`) oraz oznacza niepotwierdzone zadania jako `delayed` lub automatycznie je anuluje.
  - `services/telemetryListener.ts` — nasłuchuje telemetrii z IoT Hub (`print_started`, `print_progress`, `print_completed`, `print_failed`, `print_cancelled`), aktualizuje postęp w Cosmos DB oraz wysyła maile o zakończeniu lub błędzie druku.
  - `services/printStallMonitor.ts` — wykrywa zatrzymanie postępu aktywnego wydruku (np. koniec filamentu / wychłodzona dysza przy gorącym stole, pauza w OctoPrincie, utrata połączenia z drukarką, brak odpowiedzi agenta lub >15 min bez zmiany postępu) i wysyła alerty.
  - `services/printerStatusCache.ts` — pamięć podręczna (On-Demand RAM Cache) statusu drukarki, która uruchamia cykliczne odpytywanie `getStatus` w IoT Hub wyłącznie wtedy, gdy aktywne przeglądarki odpytują backend, automatycznie usypia po zamknięciu kart, deduplikuje równoległe zapytania i natychmiast aktualizuje stan po akcjach użytkownika oraz przychodzącej telemetrii D2C.
  - `services/alertMailService.ts` — wysyła dwujęzyczne (PL/EN) powiadomienia e-mail oraz wywołania webhook.
- Klient Cosmos DB: `@azure/cosmos` (domyślnie baza `addipi`, kontener `jobs`).
- Komunikacja IoT:
  - `azure-iothub` dla operacji po stronie serwisu (wywoływanie Direct Methods na urządzeniu)
  - `@azure/event-hubs` do odbierania telemetrii z IoT Hub
  - `azure-iot-device` i `azure-iot-device-mqtt` dla narzędzi symulatora urządzenia

## Zmienne środowiskowe

Wymagane zmienne:

- `IOT_HUB_SERVICE_CS` — service connection string do Azure IoT Hub (do wywoływania Direct Methods na agencie Raspberry Pi).
- `IOT_HUB_EVENT_HUB_CS` — connection string kompatybilny z Event Hub z IoT Hub (używany przez `TelemetryListener`).
- `COSMOS_ENDPOINT` — endpoint Cosmos DB, np. `https://<account>.documents.azure.com:443/`
- `COSMOS_KEY` — klucz główny Cosmos DB

Opcjonalne zmienne:

- `PRINTER_PORT` — port HTTP serwisu (domyślnie: `3050`)
- `AUTH_SERVICE_URL` — adres Auth Service do weryfikacji tokenów JWT (domyślnie: `http://host.docker.internal:3001`)
- `FRONTEND_URL` — adres bazowy frontendu używany w linkach w powiadomieniach e-mail (domyślnie: `http://localhost:5173`)
- `EMAIL_USER` i `EMAIL_PASSWORD` — dane logowania SMTP do wysyłki powiadomień e-mail
- `ADMIN_EMAIL` / `ADMIN_ALERT_EMAILS` — lista adresów e-mail administratorów (oddzielonych przecinkami) otrzymujących alerty
- `ALERT_WEBHOOK_URL` — opcjonalny adres webhooka dla powiadomień o zatrzymaniu/błędach druku
- `STATUS_POLL_INTERVAL_MS` — interwał odświeżania `getStatus` w IoT Hub podczas obecności aktywnych widzów (domyślnie: `15000`)
- `STATUS_IDLE_TIMEOUT_MS` — czas bez zapytań z przeglądarek, po którym odpytywanie IoT Hub zostaje uśpione (domyślnie: `30000`)
- `STATUS_ERROR_COOLDOWN_MS` — czas ważności zapamiętanego błędu komunikacji z urządzeniem/IoT Hub (domyślnie: `15000`)

Uwaga:

- Wartości w `process.env` są typu string; dokonaj konwersji i walidacji (np. port na number) przed użyciem.
- W środowisku produkcyjnym używaj magazynu sekretów (Azure Key Vault, GitHub Secrets).

## Rozwój lokalny

Wymagania: Node.js 18+ (lub nowsze LTS), npm.

Instalacja zależności:

```powershell
npm install
```

Start w trybie developerskim (hot reload):

```powershell
npm run dev
```

### Endpointy REST API

- `GET /` oraz `GET /printer/health` — zwraca `{ ok: true, time: "YYYYMMDD_HHMMSS" }`
- `GET /printer/jobs` — lista zadań drukowania (parametry query: `status`, `limit`, `offset`)
- `GET /printer/jobs/:jobId` — szczegóły konkretnego zadania (`requireAuth`)
- `GET /printer/jobs/:jobId/progress` — bieżący postęp oraz diagnostyka zatrzymania druku (`isStalled`, `stallReason`, `stallDetails`)
- `POST /printer/jobs/:jobId/confirm-ready` — potwierdzenie czystego stołu / gotowości drukarki i uruchomienie `startPrint` na urządzeniu (`requireAuth`, właściciel zadania lub admin)
- `POST /printer/jobs/:jobId/cancel` — anulowanie zaplanowanego lub trwającego zadania (`requireAuth`, właściciel lub admin; wywołuje `cancelPrint` podczas druku)
- `POST /printer/jobs/:jobId/retry` — ponowne dodanie zadania `failed` lub `cancelled` do kolejki jako `pending` (`requireAuth`)
- `DELETE /printer/jobs/:jobId` — usunięcie zakończonego/anulowanego zadania (`requireAuth` + `requireAdmin`)
- `GET /printer/status` — aktualny status drukarki (`printerState`, `isConnected`, `isConnecting`, `connectionState`, `lightOn`, `temperature`, `progress`) przez metodę `getStatus`
- `POST /printer/light` — włączenie/wyłączenie/przełączenie lampki podglądu LED (GPIO) przez metodę `setLight` (`requireAuth`)
- `POST /printer/connect` — ręczne wymuszenie połączenia szeregowego OctoPrint ↔ drukarka przez metodę `connectPrinter` (`requireAuth`)
- `GET /printer/metrics` — zagregowane statystyki zadań dla dashboardu (`queued`, `printing`, `waitingForReady`, `delayed`, `completed`, `failed`, `cancelled`, `failed24h`, `total`)

## Budowanie i uruchomienie produkcyjne

Kompilacja TypeScript:

```powershell
npm run build
```

Uruchomienie skompilowanego kodu:

```powershell
node dist/index.js
```

Skrypt `start` może kompilować i uruchamiać skompilowany artefakt.

## Docker

Budowanie obrazu multi-stage:

```powershell
docker build -t addipi-printer-service .
```

Uruchomienie z plikiem `.env`:

```powershell
docker run --rm --env-file .env -p 3050:3050 addipi-printer-service
```

Jeśli wystąpią problemy z natywnymi zależnościami na Alpine, builder używa Debian-slim dla lepszej kompatybilności. W razie potrzeby dodaj narzędzia budowania (`build-essential`, `python3`) w etapie budowy.

### Docker Compose (poziom serwisu)

W folderze serwisu (`AddiPi-Printer-Service`):

```powershell
docker compose up --build
```

### Docker Compose w monorepo (poziom top-level)

Jeśli repo zawiera wiele usług (np. `AddiPi-Printer-Service`, `AddiPi-Files-Service`, `AddiPi-Queue-Service`), plik `docker-compose.yml` na poziomie repozytorium orkiestruje wszystkie serwisy. Ścieżki w pliku compose są względne względem lokalizacji pliku — jeśli przeniesiesz plik, zaktualizuj `build.context`.

## Harmonogram, potwierdzanie gotowości i monitoring zatrzymań

- Harmonogram uruchamia się co minutę i przenosi kolejne oczekujące zadanie (`pending` / `scheduled` z `scheduledAt <= teraz` lub natychmiastowe) do stanu `waiting_for_printer_ready`, jeśli żadne inne zadanie aktualnie się nie drukuje ani nie czeka na potwierdzenie.
- Po potwierdzeniu gotowości drukarki przez właściciela zadania lub administratora (`POST /printer/jobs/:jobId/confirm-ready`) zadanie przechodzi w stan `printing`, a serwis wywołuje metodę `startPrint` na agencie Raspberry Pi.
- W trakcie druku `printStallMonitor` cyklicznie weryfikuje świeżość telemetrii oraz żywy status urządzenia (`getStatus`), wykrywając m.in. brak filamentu, pauzę lub rozłączenie drukarki i powiadamiając użytkownika oraz administratorów.
- Usługa akceptuje `scheduledAt` w elastycznych formatach ISO, takich jak `2025-11-26T16:50` (bez sekund).

## Integracja z Azure IoT Hub

- Wykorzystuje `azure-iothub` (`ServiceClient.invokeDeviceMethod`) do wywoływania metod bezpośrednich na agencie Raspberry Pi: `startPrint`, `cancelPrint`, `getStatus`, `setLight` oraz `connectPrinter`.
- Wykorzystuje `@azure/event-hubs` (`EventHubConsumerClient`) do odbierania zdarzeń telemetrycznych wysyłanych przez agenta.

## Logowanie, błędy i retry

- Usługa korzysta z `console.log` do widoczności. W produkcji przekieruj logi do scentralizowanego systemu logowania.
- Przy wywoływaniu metod urządzeń warto zaimplementować retry/backoff, aby obsłużyć przejściowe problemy sieciowe. Nieudane zadania powinny być oznaczane jako `failed` w Cosmos DB.

## Rozwiązywanie problemów

- `Message is not a constructor` — spowodowane niezgodnością eksportów w `azure-iot-device`. Repo zawiera defensywne rozpoznawanie eksportów; jeśli błąd nadal występuje, zbierz klucze eksportów i dopasujemy import.
- Ostrzeżenie ESM: `Reparsing as ES module because module syntax was detected` — rozwiązanie: albo włączyć ESM w `package.json` (`"type": "module"`) i dostosować `tsconfig`, albo kompilować do CommonJS i uruchamiać w trybie CJS (obecne obrazy Dockera domyślnie budują do CommonJS).

Jeśli budowanie Dockera kończy się błędem z powodu natywnych zależności, upewnij się, że etap budowy obrazu zawiera narzędzia budowania (w przykładowym builderze użyto Debian-slim — w razie potrzeby dodaj `build-essential`/`python3`).

## Testy i CI

- Pisanie testów jednostkowych z mockowaniem Cosmos (lub użycie emulatora) oraz IoT Hub. Użyj `nock` lub dependency injection do mockowania wywołań SDK Azure.
- Pipeline CI: uruchamiaj lint, testy, build, a następnie opcjonalnie buduj obrazy Docker i uruchamiaj testy smoke.

## Bezpieczeństwo i rekomendacje produkcyjne

- Przechowuj sekrety w Key Vault lub w systemie zarządzania sekretami CI. Nie commituj pliku `.env`.
- Stosuj zasadę najmniejszych uprawnień i rotuj klucze regularnie.
- Dodaj readiness/liveness probes i obsługę graceful shutdown.

## Wkład (Contributing)

Wkłady mile widziane. Pomysły:

- Rozszerzenie REST API o CRUD dla zadań i dodatkowe endpointy kontrolne.
- Dodanie uwierzytelniania i kontroli ról.
- Dodanie testów jednostkowych/integracyjnych oraz workflowów CI.
- Ulepszenie logowania i monitoringu.

Otwieraj issues lub PR-y ze swoimi propozycjami.

## Licencja

Projekt używa licencji ISC (zgodnie z `package.json`). Dodaj plik `LICENSE`, jeśli to konieczne.

---

Jeśli chcesz, mogę również:

- dodać `docker-compose.dev.yml` dla hot-reload i bind mountów,
- dodać przykładowe polecenia `curl` dla endpointów,
- dodać `CONTRIBUTING.md` z wytycznymi dotyczącymi PR-ów.
