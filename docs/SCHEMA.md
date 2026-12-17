# Contrato v1

## Dónde viven los datos
- Rama `main`: solo código y workflows (cambios por PR con review). **No contiene datos**.
- Rama `status-data`: solo datos (`status/v1/*.json` y `status/internal/state.json`). Es la única fuente de verdad. La escribe el bot de las sondas; los incidentes manuales llegan como PR contra `status-data`.
- Si `status-data` no existe, la primera pasada la crea huérfana (sin historia común con `main`) con los ficheros que genera el agregador: `status.json`, `history.json`, `incidents.json`, `overrides.json` (vacío) y el estado interno. No hay semilla en `main`.
- URL de lectura para consumidores (formato genérico):
  `https://raw.githubusercontent.com/<org>/<repo>/status-data/status/v1/status.json` (idem `history.json`, `incidents.json`).

## Publicar un incidente manual
1. Crear una rama desde `status-data` (no desde `main`) y editar `status/v1/incidents.json` (o `overrides.json`).
2. Abrir un PR con base `status-data`; el bot reintenta sobre lo que haya en la rama si hay carrera, así que no se pierde la edición.
3. Para que el agregador deje de gestionar un incidente automático: `source` a `"manual"` (ver más abajo). Un cambio en incidentes cuenta como cambio material y se refleja en el siguiente ciclo del bot.

## Contrato v1
Ficheros públicos en `status/v1/` de la rama `status-data`. Solo IDs lógicos: `api`, `realtime`, `cdn`, `web`.
Los nombres visibles se resuelven por i18n en el consumidor (no vienen en `status.json`/`history.json`).
Todas las fechas son UTC (ISO 8601, sufijo `Z`).

## status.json
```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-01T10:05:00Z",
  "overall": "operational",
  "groups": [
    { "id": "platform", "services": [
      { "id": "api", "status": "operational", "since": "2026-11-20T08:00:00Z" },
      { "id": "realtime", "status": "operational", "since": "2026-11-20T08:00:00Z" },
      { "id": "cdn", "status": "operational", "since": "2026-11-20T08:00:00Z" } ] },
    { "id": "web", "services": [
      { "id": "web", "status": "operational", "since": "2026-11-20T08:00:00Z" } ] }
  ]
}
```
- `status` y `overall`: `operational | degraded | outage | maintenance | unknown`.
- `overall` = el peor de los servicios con este orden: `outage > degraded > maintenance > unknown > operational`.
- `since`: último cambio del estado publicado de ese servicio.
- `unknown`: la sonda no está configurada o aún no hay datos. El consumidor debe tratar un `generatedAt` con más de 45 min de antigüedad como `unknown`.

## history.json
```json
{
  "schemaVersion": 1,
  "days": 90,
  "services": {
    "api": [ { "date": "2026-12-01", "ok": 286, "total": 288, "p95Ms": 410, "worst": "operational" } ],
    "realtime": [], "cdn": [], "web": []
  }
}
```
- Una entrada por día UTC y servicio, ordenadas por fecha ascendente; máximo 90 días (se poda lo anterior).
- Uptime del día = `ok / total` (`ok` = respuesta correcta; una respuesta degradada cuenta en `total` pero no en `ok`).
- `worst`: peor estado publicado ese día (`operational | maintenance | degraded | outage`).
- `total` puede ser 0 (día solo en mantenimiento): sin % de uptime, pintar como mantenimiento/gris.
- `p95Ms`: percentil 95 de latencia de respuestas recibidas; `null` si no hay ninguna. Un día sin entrada = sin datos.

## incidents.json
```json
{
  "schemaVersion": 1,
  "incidents": [
    {
      "id": "auto-api-20261201T1010Z",
      "source": "auto",
      "title": { "en": "Availability issues: API", "es": "Problemas de disponibilidad: API", "ca": "...", "fr": "..." },
      "status": "resolved",
      "impact": "outage",
      "services": ["api"],
      "startedAt": "2026-12-01T10:10:00Z",
      "resolvedAt": "2026-12-01T10:30:00Z",
      "durationMinutes": 20,
      "updates": [
        { "at": "2026-12-01T10:10:00Z", "status": "investigating", "source": "auto", "body": { "en": "...", "es": "...", "ca": "...", "fr": "..." } },
        { "at": "2026-12-01T10:30:00Z", "status": "resolved", "source": "auto", "body": { "en": "...", "es": "...", "ca": "...", "fr": "..." } }
      ]
    }
  ]
}
```
- Orden: más reciente primero (los automáticos se insertan al principio).
- `status`: `investigating | identified | monitoring | resolved`. `impact`: `degraded | outage`.
- `resolvedAt` y `durationMinutes`: `null` mientras está abierto. Los incidentes manuales pueden omitirlos.
- `startedAt` de un incidente automático = momento de detección (al cruzar el umbral), no del primer fallo. La duración se mide desde ahí hasta la recuperación confirmada.
- `title` y `body`: objetos por idioma (`en`, `es`, `ca`, `fr`); fallback `en` y luego `es`.
- `source` (opcional): `"auto"` o `"manual"`. Ausente = manual.
- Los incidentes automáticos resueltos se podan a los 90 días; los manuales nunca.

### Automático vs manual
Un incidente con `source: "auto"` lo gestiona el agregador, y solo estos campos: `status` (solo a `investigating` al reabrir o `resolved` al cerrar), `impact` (sube a `outage`), `resolvedAt`, `durationMinutes`, y los `updates` que llevan `source: "auto"`.
Todo lo demás es de las personas y no se toca: `title`, campos añadidos (p. ej. `cause`), y cualquier update **sin** `source: "auto"` (añadir por PR updates manuales, `identified`, `monitoring`, causa).
- Para que el agregador deje de gestionar un incidente: cambiar `source` a `"manual"`.
- Si alguien lo marca `resolved` a mano mientras el servicio sigue caído, no se vuelve a abrir para esa misma caída.
- Recaída en menos de 30 min tras resolver: se reabre el mismo incidente (y se añade un update automático); pasados 30 min se abre uno nuevo.
- Si el servicio pasa a `unknown` (sonda sin configurar o sin datos) con un incidente automático abierto, se cierra con un update automático de texto fijo («sin datos de monitorización…») y `resolvedAt`/`durationMinutes` rellenos. Ese cierre **no** habilita la reapertura de 30 min: si luego vuelve con fallos, se abre un incidente nuevo al cruzar el umbral. Los incidentes manuales no se tocan.

## overrides.json
```json
{
  "schemaVersion": 1,
  "overrides": [
    { "services": ["api"], "status": "maintenance", "from": "2026-12-02T01:00:00Z", "until": "2026-12-02T03:00:00Z", "reason": "texto interno opcional" }
  ]
}
```
- `status` solo `maintenance | degraded` (nunca `operational`: un override no puede ocultar una caída).
- `until` obligatorio; caduca solo. `from` opcional.
- `maintenance`: publica `maintenance`, silencia la apertura automática de incidentes y esas muestras no cuentan en el uptime.
- `degraded`: fuerza `degraded` salvo que el estado automático sea peor (`outage`).

## Umbrales
| Regla | Valor |
|---|---|
| Frecuencia de sonda | cada 5 min (cron de GitHub; con jitter) |
| Commits a `status-data` | al momento ante cambio material (estado publicado de algún servicio, `overall`, incidente abierto/actualizado/resuelto, efecto de un override); sin cambio, 1 cada ~15 min (≈96/día como máximo en régimen normal) |
| Sonda | timeout 10 s, hasta 3 intentos, 2 s de pausa |
| `outage` / incidente | 3 fallos consecutivos (~15 min) |
| `degraded` / incidente | 3 respuestas degradadas consecutivas (503 del deep health) |
| Cierre | 2 respuestas correctas consecutivas |
| Reapertura | recaída < 30 min tras resolver |
| Histórico | 90 días |
| `degraded` por latencia (p95) | no implementado; a calibrar con datos reales |

Sonda: `api` y `realtime` → 200 = ok, 503 = degraded, otro/fallo = down. `cdn` → HEAD con cache-busting, 2xx = ok. `web` → GET de la home, 2xx = ok. Sonda sin configurar = `unknown` (no cuenta como caída).

## Fichero interno
`status/internal/state.json` es estado del agregador (rachas, incidente vinculado, muestras de latencia del día, huella del último commit). No es parte del contrato y no debe consumirse ni editarse a mano.

### Pasadas sin commit
Las pasadas sin cambio material no commitean. Sus rachas de fallos y muestras (`ok`/`total`/p95 del día) se acumulan en `actions/cache` (`state.json` + `history.json`) y entran en la rama en el siguiente commit. Por eso `generatedAt` de `status.json` puede tener hasta ~15-20 min de antigüedad en condiciones normales (el umbral de obsoleto del consumidor, 45 min, lo cubre con margen: 15 min de commit + jitter del cron + una pasada perdida).
- Se usa la caché solo si su `updatedAt` es posterior al de la rama; si falta, expiró o está corrupta, se parte de la rama: se pierden como mucho las muestras de las últimas pasadas sin commit y la detección de una caída puede retrasarse, pero no se abre ni cierra un incidente erróneamente (todo cambio de incidente se commitea al momento).
- La caché solo se actualiza si la pasada terminó bien (publicación o decisión de no commitear confirmada).
