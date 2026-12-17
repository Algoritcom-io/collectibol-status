# Configuración manual (una vez)

Pasos en Settings del repositorio; no se pueden hacer desde el código.

1. **Environment**: Settings > Environments > New environment, nombre `status-probe`.
2. **Regla de rama**: en ese environment, Deployment branches and tags > Selected branches and tags > añadir `main`.
3. **Secrets del environment** (Environment secrets, no Repository secrets): `API_HEALTH_URL`, `WS_HEALTH_URL`, `CDN_PROBE_URL`, `WEB_URL`.
   Una sonda sin secret (o vacío) se publica como `unknown`.
4. Si existían como Repository secrets, eliminarlos para que solo el environment los tenga.

## Notas
- El job usa `environment: { name: status-probe, deployment: false }`: accede a los secrets del environment sin crear un
  deployment por ejecución. Según la documentación de GitHub, `deployment: false` no es compatible con
  reglas de protección personalizadas (apps de terceros); la restricción a `main` se mantiene además con
  `if: github.ref == 'refs/heads/main'` en el job.
- Si GitHub no aplicase la regla de rama sin deployment, el `if` sigue siendo la barrera efectiva.
- Datos publicados en la rama `status-data`; ver `docs/SCHEMA.md`.
