# asknostr — Active Roadmap

**Estado:** código en `main` incluye `/help`, `/stats` y `/transparency` por nota pública y DM NIP-17/NIP-04. `/transparency` suma recibos NIP-57, no el saldo de wallet. El contenedor que está corriendo aún usa la imagen previa; falta una prueba real de Zap y decidir/revisar despliegue.
**Actualizado:** 2026-12-16.
**Objetivo activo:** preparar y lanzar v1 gratuita. La V2 agrupará comandos y, en una etapa posterior, los pagos por Zaps; son funcionalidades separadas.

## Referencia histórica

El diseño, alcance y resultados de la implementación y validación de v1 están archivados en [`docs/history/v1-implementation.md`](history/v1-implementation.md). Ese archivo es histórico; los pendientes de producción se rastrean aquí.

## Estado verificado

- El bot reconstruye raíz, padre directo y notas citadas, consulta el agente y publica una respuesta NIP-10 hija directa de la mención.
- Prueba E2E contextual con `opencode/big-pickle`: publicación, firma y tags verificados; usuario confirmó la visualización en Primal.
- Deduplicación probada: reentregas del mismo evento no publicaron una segunda respuesta.
- `bun install --frozen-lockfile`, `bun test` (12 tests/66 aserciones), `tsc --noEmit` y `docker compose config --quiet` pasaron. Docker se validó solo sintácticamente, no E2E.
- `NOSTR_SECRET_KEY` se excluye del entorno hijo de OpenCode/Codex. `.env` está ignorado por Git.
- Local y Docker usan `ASKNOSTR_DATA_DIR` (por defecto `./data`) para el mismo `asknostr.db`; Docker usa un bind mount, no el volumen nombrado anterior. Un lock file junto a SQLite impide iniciar una segunda instancia asknostr contra esa base. Si el proceso termina abruptamente, hay que verificar que no siga ejecutándose antes de borrar manualmente el lock obsoleto.
- Al arrancar, `NOSTR_RELAYS` sirve de bootstrap; la lista NIP-65 `kind:10002` propia del bot define relays de lectura y escritura. Si no se encuentra una lista utilizable, el bot vuelve a `NOSTR_RELAYS`.
- Se eliminaron los campos `BOT_NAME`, `BOT_DISPLAY_NAME`, `BOT_ABOUT` y demás metadatos de perfil de la configuración, junto con el comando `profile` que podía publicar y sobrescribir `kind:0`. El bot usa la pubkey de la cuenta; los clientes Nostr resuelven su perfil publicado en la red. No hace falta duplicar ni volver a publicar esos datos para iniciar asknostr.
- Tras retirar la configuración de perfil: `bun test` (15 tests/74 aserciones), `bun run typecheck`, `bun run src/index.ts help` y `docker compose config --quiet` pasan. No se hizo publicación ni prueba E2E nueva.
- V2 comandos: dispatcher previo al modelo para `/help`, `/stats` y `/transparency`, respuesta pública en el hilo y respuesta privada NIP-17/NIP-04.
- El bot publica automáticamente `kind:10050` en sus relays bootstrap si todavía no tiene lista NIP-17. Escucha DMs NIP-17 (`kind:1059`) y NIP-04 legado (`kind:4`), y responde usando el mismo protocolo del mensaje recibido.
- Verificación local antes de `/transparency`: `bun test` (22 tests/106 aserciones), `bun run typecheck` y `git diff --check` pasan. E2E NIP-17 en relays reales con una identidad de prueba: `/stats` recibido, ejecutado y respuesta privada recuperada y descifrada. En la prueba real del cliente del usuario, se detectó un DM NIP-04, `/stats` se ejecutó y la respuesta NIP-04 fue aceptada por un relay del inbox del usuario.
- `/help` comparte el catálogo `BOT_COMMANDS` con el parser; los comandos desconocidos y la respuesta de ayuda se generan desde esa única lista. La guía documenta `/help`, `/stats` y `/transparency`.
- `/transparency` contabiliza recibos de Zaps Nostr NIP-57 y nunca los presenta como saldo restante de la wallet.
- Seguridad de agentes: OpenCode CLI se invoca con `--agent plan` y reglas de permisos que deniegan todas las herramientas; el modo OpenCode `server` falla cerrado. Codex usa `--sandbox read-only`; Ollama/OpenAI compatibles solo reciben mensajes por HTTP y no tienen herramientas ejecutables habilitadas.
- Docker local: `asknostr` está activo con `restart: unless-stopped`, raíz read-only, capabilities eliminadas, `no-new-privileges`, límite de procesos y únicamente `data/` montado con escritura. Carga el provider/modelo del mismo `.env` que la ejecución local. La instancia Bun local está detenida para evitar dos procesos contra SQLite.
- El arranque obtiene backup consistente SQLite con `VACUUM INTO` después de adquirir el lock y antes de migraciones/listeners. Comprueba integridad del original y snapshot, guarda en `data/backups/`, permisos 0700/0600, retención de 14; fallo bloquea el arranque. Tests cubren lectura, retención y corrupción.
- El perfil actual publica `chewymaid44@walletofsatoshi.com`; el endpoint LNURL-pay consultado por HTTPS anuncia `allowsNostr:true` y una `nostrPubkey` para firmar recibos. El bot resuelve esa clave al iniciar y filtra `kind:9735` por la pubkey receptora y la fuente confiable.
- Zap validation: firma del evento de recibo y del `kind:9734` incluido, `p` del receptor igual a la pubkey del bot, importe `amount` en millisats igual al importe del `bolt11`, autor del recibo igual a `nostrPubkey` LNURL. Los event IDs son idempotentes; se guardan millisats y el comando muestra sats con hasta 3 decimales.
- Límite NIP-57: el recibo es una declaración firmada por el proveedor, no una prueba criptográfica independiente del pago. Los relay archives pueden omitir eventos; el mensaje público describe la cifra como total registrado, no como todo el historial garantizado.
- E2E Docker anterior al nuevo colector: `/help` y placeholder `/transparency` respondieron por NIP-04 en relays reales. No se ha hecho un Zap real ni desplegado esta actualización.
- Verificación actual: `bun test` (28 tests/139 aserciones), `bun run typecheck` y `docker compose config --quiet` pasan. Consulta pública confirmó el perfil `chewymaid44@walletofsatoshi.com`, LNURL-pay con `allowsNostr:true` y la clave de recibos. El filtro histórico en tres relays devolvió 0 eventos para esa pubkey; eso no prueba que no hubiera zaps, ni sustituye el E2E de un kind:9735 real.
- Limitación de verificación OpenCode: el intento de generar una respuesta para probar el bloqueo de escritura no llegó al modelo porque OpenCode devolvió `429 Free usage limit reached`; no se afirma que la prueba dinámica del canary haya pasado. La política de configuración y el rechazo del modo remoto sí están cubiertos estructuralmente por tests.
- Se añadió [`docs/GUIDE.md`](GUIDE.md) como guía breve de interacción para usuarios; el README enlaza a ella. Mantenerla al día con cada cambio observable para quien interactúa con el bot.
- Para despliegues anteriores con volumen nombrado `asknostr_data`, la base no se migra automáticamente: copiarla al directorio `ASKNOSTR_DATA_DIR` antes de cambiar al bind mount y conservar el volumen original hasta comprobar los datos.
- Verificación de estos cambios: `bun test` (15 tests/74 aserciones), `tsc --noEmit` y `docker compose config --quiet` pasaron. Son pruebas locales; no se ha validado aún el comportamiento E2E de Docker ni la conectividad en vivo a NIP-65.
- No se ha instalado un servicio persistente ni abierto el bot a usuarios de producción. El árbol local aún no tiene commits y los archivos aparecen sin seguimiento; revisar antes de crear un snapshot. No hacer commit, push, tag o despliegue sin autorización.

## V1 — Lanzamiento gratuito en producción

V1 no cobra, no exige saldo y no procesa Zaps. Mantener `AGENT_ALLOW_WEB=false` salvo que se decida explícitamente otra política. No reutilizar la identidad temporal de pruebas.

### Checklist de lanzamiento

- [ ] Revisar el árbol completo, dependencias/lockfile, README, `AGENT.md`, `.env.example` y que no haya secretos. Acordar y crear un snapshot local revisable; pedir autorización antes de cualquier commit.
- [ ] Elegir/configurar identidad Nostr de producción de forma segura fuera de Git; restringir permisos del archivo `.env` y guardar un respaldo seguro de la `nsec`.
- [ ] Verificar relays de entrada/salida, perfil público y lista NIP-65. No ejecutar dos instancias con la misma identidad.
- [ ] Confirmar acceso y condiciones del modelo elegido en OpenCode. Correr `bun run doctor` y una inferencia real con `bun run ask`; fallback apagado para la aceptación inicial.
- [ ] Instalar con `launchd` en la máquina elegida: editar rutas absolutas, confirmar que `.env` se carga y el CLI OpenCode está en `PATH`, crear rutas de logs/base de datos y probar inicio/parada/reinicio. Evitar suspensión del equipo.
- [ ] Hacer un lanzamiento controlado, inicialmente con allowlist si hace falta. Probar una mención real de otra cuenta y comprobar contexto, publicación, logs y ausencia de duplicados.
- [ ] Probar cambio ordenado entre ejecución local y Docker, reinicio del proceso/host y persistencia del mismo archivo SQLite; dejar instrucciones para resolver un lock obsoleto.
- [x] Crear backup SQLite online al inicio de la instancia, tras tomar el lock, con snapshot temporal, validación, rename atómico y retención/permisos restrictivos.
- [x] Validar integridad de base y snapshot antes de iniciar listeners; fallos son fail-closed y no reemplazan un backup válido.
- [ ] Definir y probar restauración desde backup, retención/límite de espacio y runbook de rollback. Un backup de arranque protege el estado previo al nuevo proceso, pero no repara una base ya corrupta ni sustituye una copia fuera del host; planificar copias externas y migraciones de esquema para v2.
- [ ] Definir rollback y dejar un runbook de operación.
- [ ] Abrir al público solo tras completar los pasos anteriores; monitorizar errores, latencia, fallos de relays y duplicados en el período inicial.

**Definición de “v1 en producción”:** una única instancia persistente y recuperable, cuenta de producción, modelo verificado, mención externa respondida correctamente, proceso de rollback y runbook. Sigue siendo gratuita.

**Nota de disponibilidad:** el backup al iniciar es una protección de recuperación, no una garantía de que la base original esté sana. Primero se valida la base existente y se termina el backup consistente; solo entonces el bot debe iniciar los listeners.

## V2 — Comandos y pagos, por etapas

Comandos y cobros son áreas distintas dentro de V2. Primero se decidirá el orden de trabajo según dependencias; diseñar una estructura de precios no activa cobros. V1 permanece gratuita.

### Comandos

- [x] Implementar un dispatcher de comandos compartido por notas públicas y mensajes privados NIP-17. Reconocer comandos antes de llamar al modelo.
- [x] En público, el usuario invoca con una mención explícita, por ejemplo `@asknostr /stats`; en privado, envía `/stats` por NIP-17. Las menciones y respuestas públicas continúan disponibles.
- [x] La respuesta sigue el canal de entrada: resultado público en el hilo o resultado privado en el DM. Después de cada acción pública, se intenta enviar un recibo privado; en DM, el resultado es el recibo.
- [x] `/stats` es de solo lectura y se limita al pubkey solicitante según el historial de `requests`; no llama al modelo ni cobra. Muestra totales respondidos, omitidos y fallidos.
- [x] `/help` presenta dinámicamente los comandos implementados a partir de un catálogo único usado también por el parser.
- [x] Añadir `/transparency` al catálogo y la guía; ahora muestra el total registrado de recibos de Zaps NIP-57, no un saldo de wallet.
- [x] Mantener en `docs/GUIDE.md` la tabla de comandos implementados y ejemplos públicos/DM.
- [x] Soportar entrada y salida NIP-17 usando `kind:10050`; no se usa NIP-65 como fallback para DMs.
- [x] Mantener compatibilidad NIP-04 para clientes legacy y responder por el mismo protocolo del mensaje recibido.
- [x] La ayuda del bot (`/help`) es el catálogo vigente y la fuente canónica para usuarios. `docs/GUIDE.md` queda como referencia local complementaria; no se requiere una web externa ni modificar el perfil del bot para publicar documentación.
- [x] `/models` muestra una lista numerada limitada al allowlist explícito `AGENT_AVAILABLE_MODELS`; nunca descubre ni expone modelos del servidor.
- [x] `/config` y `/config/model N` permiten ver/cambiar la preferencia solo por DM. SQLite persiste `provider/model` (no el índice) y se valida de nuevo contra el allowlist en cada consulta.
- [x] Se aplica la preferencia personal a consultas futuras; si se retira del allowlist, se usa el modelo global.
- [x] `/models`, `/config` y `/balance` aparecen en el catálogo de comandos implementados; la ayuda pública omite los comandos exclusivos de DM.

### Transparencia de Zaps Lightning recibidos

- [x] Cambiar el objetivo: no hace falta mostrar el saldo exacto de la wallet; sumar lo recibido mediante Zaps de Nostr.
- [x] Resolver dinámicamente la clave de recibos NIP-57 desde los metadatos LNURL asociados a la `lud16` del perfil firmado del bot.
- [x] Recibir y validar kind 9735, validar zap request kind 9734 incluido, destinatario e importe de factura; deduplicar por event ID y persistir.
- [x] Mostrar el agregado y fecha del último recibo registrado. Si no se puede verificar el proveedor, indicar indisponibilidad y no decir 0.
- [ ] Hacer una prueba real de Zap de importe pequeño y confirmar el kind 9735 firmado por el proveedor en relays. No pagar factura real durante este cambio.
- [ ] Medir cobertura histórica/retención de los relays configurados y decidir si hace falta consultar relays adicionales o publicar un snapshot de auditoría.

**Referencias de protocolo:** [NIP-47 (NWC, `get_balance`)](https://github.com/nostr-protocol/nips/blob/master/47.md), [NIP-57 (Zap receipts)](https://github.com/nostr-protocol/nips/blob/master/57.md), y [NIP-57 LNURL-pay](https://github.com/lnurl/luds/blob/luds/06.md).

**Límite de verificación:** NIP-57 dice que el recibo es una afirmación firmada por el proveedor LNURL, no prueba criptográfica independiente de pago. El agregado mostrará el total de recibos aceptados por el bot; su cobertura depende de los relays. El saldo exacto de wallet está fuera del objetivo acordado.

### Catálogo de precios y pagos

- [x] El precio único de respuesta de IA se configura explícitamente con `AI_REPLY_PRICE_SATS`; no se inventa tarifa ni se activa cobro por defecto. `/stats` y demás comandos no se cobran.
- [ ] Preparar migraciones de esquema para cambios de V2. La tabla de precios y el catálogo pueden existir antes de implementar pagos, pero no se debita saldo hasta activar explícitamente esa etapa.
- [x] Recibos NIP-57 validados acreditan idempotentemente al pagador si su importe es entero en sats; los fraccionarios se registran para transparencia sin redondeo.
- [x] Débitos y reembolsos se registran de forma transaccional e idempotente; saldo insuficiente evita llamar al modelo.
- [x] `/balance` muestra el crédito interno registrado, no un saldo de wallet.
- [ ] Hacer prueba real de Zap y aceptación E2E de pagos antes de habilitar `BILLING_MODE=credits` en producción.

### Documentación para usuarios

- La respuesta dinámica de `/help`, generada desde `BOT_COMMANDS`, es la fuente de verdad visible para usuarios. No se planifica generar ni publicar una página HTML externa ni actualizar el perfil Nostr para este fin.
- Mantener `docs/GUIDE.md` como referencia local opcional; no listar ahí ni en `/help` comandos que todavía no estén implementados.

**Aceptación de V2:** los comandos funcionan por nota pública o DM según su sintaxis y respetan el canal de respuesta; los recibos de finalización llegan en privado; las tarifas salen de la tabla; los cobros solo se activan cuando la etapa de pagos esté completa y probada.

Los recibos NIP-57 acreditan el ledger interno solo tras la validación documentada. `BILLING_MODE=credits` está desactivado por defecto, requiere `AI_REPLY_PRICE_SATS` positivo y no debe habilitarse en producción sin aprobación de precio y prueba real E2E de Zap.

## Lecciones aprendidas

Consultar el histórico `docs/history/v1-implementation.md` para detalles. En particular: un ACK de relay no prueba que un cliente web indexe/renderice una nota; verificar lectura desde el relay de destino y luego visualización en cliente.

## Handoff

La configuración de Docker y local usa el mismo `.env` para provider y modelo. La imagen incluye OpenCode CLI para respetar `AGENT_PROVIDER=opencode`; queda pendiente verificar una inferencia real con el modelo gratuito en contenedor. Los comandos V2 y el ledger de créditos están implementados; no se ha hecho un Zap real. No hace falta un destino de publicación web. Cambios aún sin commit.
