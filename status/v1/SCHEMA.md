# Contrato v1

Ficheros públicos en `status/v1/`. Solo IDs lógicos: `api`, `realtime`, `cdn`, `web`.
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
- `unknown`: la sonda no está configurada o aún no hay datos. El consumidor debe tratar un `generatedAt` con más de 30 min de antigüedad como `unknown`.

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
| Sonda | timeout 10 s, hasta 3 intentos, 2 s de pausa |
| `outage` / incidente | 3 fallos consecutivos (~15 min) |
| `degraded` / incidente | 3 respuestas degradadas consecutivas (503 del deep health) |
| Cierre | 2 respuestas correctas consecutivas |
| Reapertura | recaída < 30 min tras resolver |
| Histórico | 90 días |
| `degraded` por latencia (p95) | no implementado; a calibrar con datos reales |

Sonda: `api` y `realtime` → 200 = ok, 503 = degraded, otro/fallo = down. `cdn` → HEAD con cache-busting, 2xx = ok. `web` → GET de la home, 2xx = ok. Sonda sin configurar = `unknown` (no cuenta como caída).

## Fichero interno
`status/internal/state.json` es estado del agregador (rachas, incidente vinculado, muestras de latencia del día). No es parte del contrato y no debe consumirse ni editarse a mano.
