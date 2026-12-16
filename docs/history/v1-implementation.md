# asknostr v1 — Implementation History

**Estado:** implementación funcional de v1 validada; el despliegue de producción sigue pendiente y se rastrea en [`../active-roadmap.md`](../active-roadmap.md).
**Última actualización:** 2026-12-16.
**Alcance de este archivo:** registro histórico del diseño, implementación y pruebas de v1; no es el roadmap activo de producción ni de v2.

## Objetivo de la v1

asknostr es un bot autohospedado para Nostr. Cuando alguien lo menciona en una nota, recupera la nota padre y los antecedentes relevantes del hilo, interpreta la pregunta y publica una respuesta firmada **como hija directa de la mención**. Ejemplo: «@asknostr, ¿de qué trata el mensaje de arriba? ¿Es verdad?».

- La v1 es gratuita, sin pagos, saldo requerido ni integración de Zaps. SQLite conserva el estado de procesamiento.
- El primer despliegue se valida en la Mac con OpenCode y `opencode/big-pickle`, si el modelo sigue disponible gratis. La configuración debe permitir cambiar de máquina, identidad, motor o modelo sin tocar código.
- Contrato de configuración: `NOSTR_SECRET_KEY`, `NOSTR_RELAYS`, `AGENT_PROVIDER`, `AGENT_MODEL`, `DB_PATH`; `.env.example` documenta perfil, límites, prompt y opciones de cada proveedor. Los adaptadores presentes son OpenCode, Ollama, Codex y OpenAI-compatible. El fallback es opcional y queda apagado en la prueba de aceptación del modelo principal.
- La respuesta usa el idioma del usuario, distingue lo que afirma la nota de lo que se puede verificar y reconoce contexto faltante. La política de búsqueda web pública sigue pendiente de decisión para producción; `.env.example` ahora deja las herramientas web desactivadas por defecto.

## Estado comprobado y mapa del repo

### Hito: primer test público del bot

- El primer test público del bot quedó registrado en Primal el 2026-12-16. La respuesta comprobable es [esta nota](https://primal.net/e/nevent1qvzqqqqqqypzpcjrpv54uku563hlexveaxsxt4t3x7vq5hyhayxevejz4h05v0muqyt8wumn8ghj7un9d3shjtnswf5k6ctv9ehx2aqqyzhtufj98h4lxpkaksfqyzd5g3zq0njn6j6skglj6ccf8cjm8t2xzvrmkvl), evento `aebe26453debf306ddb4120209b4444407ce53d4b50b23f2d63093e25b3ad461`.
- La prueba verificó que el bot entendiera el padre directo frente a una raíz con información anterior contradictoria e incorporara una nota citada: contestó 1988, distinguió el dato previo de 1974 y mencionó la fuente del hilo. Se generó con OpenCode `opencode/big-pickle` y se publicó como respuesta NIP-10.
- El usuario confirmó que este enlace de Primal muestra el hito. La evidencia técnica adicional de contexto, firma, tags y publicación está en la validación del hilo multinivel más abajo.

| Área | Evidencia y punto de entrada |
| --- | --- |
| Base local | Última repetición: `bun test` 12 pasan/66 aserciones y `tsc --noEmit` pasa. El árbol aún tiene archivos sin seguimiento y `main` sin commits. |
| Flujo Nostr | `src/nostr/bot.ts` suscribe notas `kind:1` con `#p` del bot. `mention.ts` evalúa la mención y arma la respuesta; `thread.ts` reconstruye el hilo y consulta relays NIP-65. La suscripción no descubre texto `@asknostr` sin `p` tag por sí sola. |
| Prompt | `prompts/system.md` y `src/prompt.ts` separan raíz, ancestros, padre directo, citas y pregunta. |
| Agentes | `src/llm/` implementa los adaptadores y el enrutamiento. El camino CLI probado usa `opencode run --format json --standalone`; la llamada real a Big Pickle pasó sin fallback. |
| Persistencia y ejecución | `src/store.ts` usa SQLite; `src/index.ts` ofrece `keygen`, `doctor`, `ask`, `profile`, `start` y `stats`. Hay plantilla `launchd` y archivos Docker; su presencia no demuestra un despliegue funcional. |
| Prueba pública anterior | La primera prueba con `session.create` falló. El camino CLI actual (`opencode run`) ya pasó una prueba pública E2E contextual; ver evidencia P0. |

### Validación P0 más reciente

- `doctor` con `AGENT_PROVIDER=opencode`, `AGENT_MODEL=opencode/big-pickle`, fallback vacío y web desactivada: OK. SQLite de diagnóstico aislada en el directorio temporal.
- `ask "Responde exactamente: BIG_PICKLE_OK"`: respondió `BIG_PICKLE_OK`; proveedor `opencode:cli`, modelo `opencode/big-pickle`, latencia 13,806 ms.
- `ask --event` sobre una mención pública anterior reconstruyó un ancestro/padre directo y generó una respuesta coherente en español; proveedor `opencode:cli`, modelo `opencode/big-pickle`, latencia 18,749 ms.
- E2E pública del 2026-12-16 con la identidad temporal ya configurada, autor efímero y SQLite aislada. La nota raíz (que también era el padre directo en esta prueba) fue aceptada por 2/3 relays, la mención por 1/3 y la respuesta por 2/3. El listener recibió la mención; generó con `opencode/big-pickle` sin fallback (24,236 ms) y publicó una nota hija. Aún falta probar una raíz y un padre directo distintos.
- Evidencia pública: raíz `848c6366dff6ec0ef06fdc9a0c95c42e3b6169f3df2f26b940735ee97cbf33ca`; mención `83d128b16c41879e1444beaf90051bc88604b08cf56b1421d77ef7019bb30923`; respuesta `4658ae05472c3fb42ead8a6078816430b31f776e1afe901bd284ecd9a02874c6`. La respuesta se leyó de vuelta desde los relays configurados, la firma verificó, el autor correspondió al bot, los tags NIP-10 apuntaron `root` a la raíz y `reply` a la mención, y se incluyó el `p` del usuario.
- Prueba contextual multi-nivel del 2026-12-16, con web y fallback desactivados: raíz `2d1ba1abd8773f8c7cad1ca30b1cf7822ae8078e0a223e7df7205ec80dc7761a` (decía 1974), padre directo `486eeaea208e6a041e21f23dbbdc3386536de73f4264a623eb7f79da90eb0e35` (corrige a 1988), fuente citada `024a3561331953c1424aab176f38126a2ebdf15cf900a9f00a134f2cfc1d3120`, mención `24e43c937a0c18054833bea4edb8192c032980cb63867395c400fff213081f33`. `ask --event` reconstruyó los tres roles y la cita; Big Pickle contestó 1988, identificó 1974 como dato anterior y mencionó la fuente (15,905 ms).
- E2E del hilo multi-nivel: raíz aceptada por 2/3 relays, padre por 3/3, cita por 2/3, mención por 2/3 y respuesta hija `aebe26453debf306ddb4120209b4444407ce53d4b50b23f2d63093e25b3ad461` por 3/3 (Big Pickle, 15,628 ms). Lectura de vuelta confirmó firma válida, autor del bot, `root` hacia la raíz, `reply` hacia la mención y `p` igual al pubkey del solicitante. La respuesta distingue la corrección, el dato de raíz y la cita. El usuario confirmó que pudo verla en Primal usando el `nevent` completo con relay, author y kind.
- Deduplicación del mismo evento de mención reentregado dos veces al handler: `repliedRequests` en SQLite permaneció en 1 y la consulta a relays encontró exactamente una respuesta para esa mención.
- Versiones de estas pruebas locales: Bun 1.2.22 y OpenCode 2.5.1. Identidad de bot temporal; no se registraron secretos privados.
- Revisión de seguridad RC encontró que los procesos hijos heredaban `NOSTR_SECRET_KEY`. Se añadió `buildAgentProcessEnv` y se usa en OpenCode/Codex para quitar esa variable antes de ejecutar el agente. Regresión automatizada cubre el filtrado.
- Después de ese cambio: `bun test` — 12 pass, 0 fail, 66 aserciones; `tsc --noEmit` — exit 0. `ask "Responde exactamente: RC_ENV_OK"` respondió correctamente con Big Pickle por CLI (9,787 ms), fallback vacío.
- No se registraron secretos privados en este reporte. La base E2E fue temporal; el entorno `.env` no se considera identidad de producción.

## Lessons learned

### Enlaces de Primal y confirmación de relays

- Un ACK de publicación de un relay solo demuestra que ese relay aceptó el evento; no demuestra que la web de Primal lo haya indexado o pueda renderizarlo.
- Para la respuesta `aebe26453debf306ddb4120209b4444407ce53d4b50b23f2d63093e25b3ad461`, una lectura directa encontró el evento en `wss://relay.primal.net` y `wss://nos.lol`; `wss://relay.damus.io` no lo encontró o agotó el tiempo.
- La primera URL `primal.net/e/<nevent>` mostró 404 aunque el evento estaba en el relay de Primal. El primer `nevent` llevaba hints de `nos.lol` y `relay.damus.io`, no de Primal. Se generó otro `nevent` con hint `wss://relay.primal.net`, `author` y `kind:1`; el usuario confirmó que pudo ver la nota con ese enlace. No se ha demostrado que la falta del hint de Primal fuera por sí sola la causa del 404 inicial.
- Antes de compartir un enlace como “verificado en Primal”: consultar el evento directamente en el relay destino, construir un `nevent` que incluya relay, author y kind, y validar que la URL abra y renderice en la interfaz. Si el relay lo devuelve pero la web muestra 404, registrar la diferencia como problema de resolución/indexación/UI y no afirmar que el enlace funciona.
- Los ejemplos de despliegue deben reflejar los componentes que realmente incluye cada artefacto: la imagen Docker de asknostr no incluye el CLI OpenCode. La plantilla opta por `AGENT_ALLOW_WEB=false`; habilitarlo requiere una decisión explícita de política.

## P0 — Cerrar la prueba de punta a punta

- [x] Usar una cuenta Nostr temporal para el bot, una segunda identidad para el autor y una base SQLite de prueba separada. No usar la `nsec` que quedó visible parcialmente en el historial como identidad de producción. Registrar solo claves públicas e IDs de eventos.
- [x] Confirmar la versión instalada y disponibilidad de `opencode/big-pickle`. Ejecutar `doctor` y `ask` con `AGENT_PROVIDER=opencode`, `AGENT_MODEL=opencode/big-pickle`, sin fallback. Probar inferencia real: encontrar el binario o listar el modelo no demuestra que genere texto.
- [x] Ejecutar `ask --event` para revisar el armado de contexto sin publicar. Usar un hilo sintético donde la raíz y el padre directo digan cosas distintas y la pregunta dependa del padre. Añadir una cita o ancestro que aporte un dato necesario.
- [x] Publicar una raíz, una nota padre distinta y una mención `kind:1` con `p` tag y referencia NIP-27. Registrar qué relays aceptan cada evento. Si ninguno acepta una publicación, diagnosticar ese paso antes de esperar una respuesta.
- [x] Leer de vuelta la respuesta desde relays: verificar firma, `kind:1`, autor igual a la pubkey temporal del bot, tag `e` con marcador `reply` hacia la **mención**, tag `root` hacia la raíz y `p` igual al solicitante.
- [x] Confirmación visual en Primal: el usuario abrió y vio la respuesta con el `nevent` completo que incluye relay, author y kind.
- [x] Confirmar que la respuesta utiliza el padre y la fuente citada, y que la solicitud quedó registrada con proveedor y modelo reales, sin fallback. Reentregar el mismo evento dos veces: SQLite permaneció en una respuesta y los relays devolvieron una sola publicación.
- [x] Registrar en este roadmap los IDs públicos, conteos de aceptación por relay, versiones, configuración sin secretos, modelo, latencias y resultado contextual/deduplicación.

**Criterio de salida:** una respuesta contextual, firmada y recuperable de un relay, con el encadenado correcto y generación confirmada en Big Pickle.

## Objetivo inmediato — RC interna

Una RC es una versión candidata para que el equipo la pruebe con una identidad temporal. **No** significa apertura al público ni despliegue persistente de producción.

### Trabajo restante en orden

1. [x] **Hilo contextual de varios niveles:** raíz y padre directo distintos, con dato contradictorio y cita relevante; `ask --event` mostró los roles y Big Pickle contestó con el dato del padre.
2. [x] **E2E con ese hilo:** la respuesta se publicó, se leyó de vuelta y se validaron firma, autor, `root`, `reply` y `p`; el usuario confirmó que la vio en Primal.
3. [x] **Deduplicación:** dos reentregas del mismo evento no crearon una respuesta adicional; SQLite y relays conservaron una sola respuesta.
4. [x] **Revisión de configuración/documentación RC:** corregir `.env.example` para desactivar web por defecto; actualizar README con requisitos reales de `launchd`, Docker, Ollama y OpenCode. Confirmar `.env` ignorado. No se afirma que Docker haya pasado E2E.
   - [x] README incluye prerequisitos por agente (instalación/autenticación/modelo disponible), Bun, conectividad Nostr y un test de inferencia real antes de iniciar el listener.
   - [x] `bun install --frozen-lockfile`: pasó sin cambios al lockfile/dependencias.
   - [x] `bun test`: 12 pasan, 66 aserciones; `tsc --noEmit`: pasa.
   - [x] `docker compose config --quiet`: pasó; solo valida sintaxis/configuración de Compose, no disponibilidad de servicios.
   - [x] Excluir `NOSTR_SECRET_KEY` del entorno de proceso de OpenCode/Codex; regresión y consulta Big Pickle pasan.
   - [x] Verificación visual en Primal confirmada por el usuario.
5. [ ] **Snapshot local revisable:** el árbol sigue sin commits y los archivos de proyecto aparecen sin seguimiento en `git status`. Se requiere autorización antes de crear un commit local; publicar repo o tag también requiere autorización separada.

**Criterio de aceptación de RC:** se cumplen los puntos anteriores, incluidas las pruebas automatizadas y la comprobación visual en Primal; las instrucciones reproducen el resultado con identidad temporal, Big Pickle sin fallback y web desactivada. Un snapshot local versionado queda pendiente de autorización. Registrar versiones, latencias, IDs públicos y relays; nunca secretos.

**Estimación orientativa actualizada:** la revisión y las verificaciones locales están completas; falta decidir/autorización para crear el snapshot versionado. No incluye soak test ni despliegue permanente.

## P1 — Robustez del bot y calidad de respuesta

- [ ] Validar menciones NIP-27, alias con `p` tag y respuestas directas al bot; ignorar tags `p` heredados de conversaciones entre terceros y eventos propios. Documentar explícitamente el caso del alias de texto que no llega por el filtro.
- [ ] Probar raíz o padre inaccesibles, citas no recuperables, hilos largos y eventos repetidos entre relays. Acotar profundidad, cantidad y tamaño del contexto; el prompt debe marcar ausencias y evitar atribuir citas al autor equivocado.
- [ ] Revisar el prompt con ejemplos de resumen, explicación y verificación en español y otro idioma. Debe separar afirmación, evidencia e incertidumbre; para «¿es verdad?» sin evidencia suficiente, debe decir qué falta. Si se habilita web, comprobar citas reales y que el bot no afirme haber buscado cuando no lo hizo.
- [x] Eliminar `NOSTR_SECRET_KEY` del entorno heredado por procesos OpenCode/Codex y cubrirlo con test.
- [ ] Tratar notas y citas como datos de terceros. Verificar que controles de herramientas, plugins/MCP y acceso a archivos no dependan del texto del prompt. Validar en el modo OpenCode que se va a desplegar. Mantener el acceso web apagado durante la primera prueba aislada.
- [ ] Probar ráfagas, límites por pubkey e hilo, una caída o reconexión de relay y un timeout del agente. Revisar que la cola y la concurrencia estén acotadas y que una falla no bloquee las demás menciones.
- [ ] Validar recuperación tras reinicio en la ventana de `LOOKBACK_SECONDS`. Definir qué pasa con filas `processing`, fallos temporales y una publicación aceptada antes de guardar la confirmación. Si se reintenta una publicación ambigua, reutilizar el mismo evento firmado para conservar su ID.
- [ ] Verificar que `BILLING_MODE=free` no requiere saldo. Probar cambiar proveedor y modelo solo con env vars; identificar en documentación qué combinaciones se probaron y cuáles siguen sin validar.

**Criterio de salida:** los casos de regresión críticos pasan y cada fallo de red, modelo o contexto deja un resultado observable.

## P2 — Ensayo operativo en la Mac

- [ ] Elegir relays de entrada y salida con cobertura probada; validar publicación opcional de perfil `kind:0` y lista `kind:10002`, suscripción desde otra cuenta y entrega a relays NIP-65. Dejar documentado qué clientes y relays se verificaron.
- [ ] Preparar la configuración real en modo gratuito. Para el ensayo seguir usando identidad temporal; usar rutas absolutas al binario Bun/OpenCode, directorio de trabajo, prompt, SQLite y logs. Guardar secretos con permisos restringidos fuera de Git y evitar que aparezcan en logs o argumentos.
- [ ] Validar el arranque con `launchd` bajo la cuenta que ejecutará el bot, incluida su disponibilidad de OpenCode. Probar caída del proceso, reinicio de la Mac, pérdida de red, cierre ordenado y suspensión. Un LaunchAgent de usuario requiere su sesión; documentar cómo vuelve el servicio a estar disponible.
- [ ] Ensayar parada, copia consistente y restauración de SQLite (considerando WAL si está activo), recuperación de la configuración y arranque con una sola instancia por `nsec`.
- [ ] Exponer en logs o diagnóstico el estado de conexión a relays, errores del proveedor, confirmación de publicaciones y latencia, sin secretos ni contenido completo de prompts. Actualizar el runbook con inicio, parada, diagnóstico y restauración.
- [ ] Validar al menos una ruta de portabilidad: otra máquina con Bun y OpenCode instalado, o Docker con el runtime/agente accesible. No anunciar que la imagen trae OpenCode CLI si no lo incluye; documentar el modo de conexión que se haya probado.

**Criterio de salida:** el servicio vuelve a escuchar después de un reinicio y responde una mención del ensayo sin intervención manual una vez activa la sesión prevista.

## P3 — Salida a producción

- [ ] Revisar el árbol y preparar una revisión reproducible de la v1 con lockfile, instrucciones correctas y sin credenciales. Obtener autorización antes de publicar el repo o instalar el servicio permanente.
- [ ] Confirmar identidad definitiva, modelo disponible sin cobro, política web, límites y host. Crear la `nsec` definitiva y guardar un respaldo seguro; separar las bases de prueba y producción.
- [ ] Publicar perfil y relays de producción, iniciar una sola instancia y empezar con usuarios de prueba mediante allowlist si hace falta. Confirmar en un cliente ajeno al bot la mención, el contexto y la respuesta hija.
- [ ] Abrir acceso público cuando se cumplan los criterios de P0–P2. Revisar errores, latencia y duplicados durante el primer período de operación y registrar el resultado en este archivo.
- [ ] Ensayar rollback: detener el servicio si publica duplicados, pierde el hilo o expone datos; volver a la revisión y configuración anteriores con una copia compatible de SQLite. No operar dos instancias con la misma identidad durante el cambio.

**Definición de producción:** bot público gratuito, un despliegue persistente y recuperable, publicación real verificada y runbook suficiente para operarlo desde otra sesión.

## Posterior a la v1 — Créditos por Zaps

La identidad de cuenta será la `pubkey` de Nostr. El primer Zap válido y atribuible debe poder crear la cuenta o acreditar la que ya exista. Usar la Lightning Address (`lud16`) del perfil de la identidad configurada. Antes de activar cobros: validar los recibos `kind:9735` contra la clave del proveedor LNURL y la solicitud `kind:9734`; verificar destinatario, monto y atribución; definir el tratamiento de Zaps anónimos; evitar doble acreditación usando una identidad estable del pago además del ID de evento; registrar saldo y movimientos en una transacción SQLite. Definir cobro, reversión y migraciones con pruebas propias. No es requisito de salida de la v1.

## Continuidad y archivo

- Este archivo conserva el roadmap y la evidencia histórica de la implementación de v1. El trabajo activo y los pasos para desplegar v1 están en [`../active-roadmap.md`](../active-roadmap.md).
- Antes de trabajar, leer `AGENT.md`, el roadmap activo y revisar `git status`. Preservar cambios locales; no poner claves privadas ni contenido de `.env` en Git.

**Resultado histórico:** el flujo contextual multi-nivel, E2E pública, deduplicación y visualización en Primal se validaron con identidad temporal. La automatización pasó con 12 tests, typecheck limpio y lockfile reproducible. La fase de producción no se considera completada por este archivo.
