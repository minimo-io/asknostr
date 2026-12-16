# Guía

Menciona a asknostr en una nota nueva o en una respuesta y escribe qué quieres saber. También puedes responder a una nota del bot para continuar la conversación. Los mensajes privados se reciben mediante NIP-17; también se admite NIP-04 para clientes que todavía lo usan, y la respuesta usa el mismo protocolo.

Puede explicar una nota, resumir un hilo o analizar una afirmación usando el contexto disponible. Responde públicamente en el idioma de tu pregunta.

Como es una IA, puede equivocarse; comprueba la información importante. El modo predeterminado es gratuito. Si el administrador activa `credits` con un precio explícito, cada respuesta de IA se cobra a ese precio.

## Comandos

Los comandos públicos requieren mencionar explícitamente a asknostr. En un mensaje privado basta con enviar el comando; el bot admite NIP-17 y NIP-04.

| Comando | Para qué sirve | Nota pública | Mensaje privado |
| --- | --- | --- | --- |
| `/help` | Muestra los comandos disponibles y cómo usarlos. | Menciona a asknostr y escribe `/help` | `/help` |
| `/stats` | Muestra el número de solicitudes respondidas, omitidas y fallidas de tu cuenta; solo consulta tus propios datos. | `@asknostr /stats` o `nostr:<mención de asknostr> /stats` | `/stats` |
| `/transparency` | Muestra el total acumulado de recibos de Zaps Nostr NIP-57 verificados y registrados; no es el saldo de la wallet. | Menciona a asknostr y escribe `/transparency` | `/transparency` |
| `/models` | Muestra los modelos habilitados explícitamente por el administrador. | No disponible | `/models` |
| `/config` | Muestra tu modelo actual y cómo cambiarlo. | No disponible | `/config` |
| `/config/model N` | Selecciona el modelo N de `/models`; solo se acepta por DM. | No disponible | `/config/model 2` |
| `/balance` | Muestra tus créditos acreditados por recibos NIP-57. | No disponible | `/balance` |
| `/models` | Muestra los modelos habilitados explícitamente por el administrador. | No disponible | `/models` |
| `/config` | Muestra tu modelo actual y cómo cambiarlo. | No disponible | `/config` |
| `/config/model N` | Selecciona el modelo N de `/models`; solo se acepta por DM. | No disponible | `/config/model 2` |
| `/balance` | Muestra tus créditos acreditados por recibos NIP-57. | No disponible | `/balance` |

La respuesta de `/help`, generada desde el catálogo de comandos implementados, es la fuente vigente de comandos para los usuarios. Esta guía local es solo una referencia complementaria. `/transparency` suma recibos NIP-57 firmados por la clave anunciada en los metadatos LNURL del perfil del bot, después de validar la firma y el importe. No representa el saldo restante de la wallet. Los recibos son afirmaciones del proveedor LNURL y el historial observado puede ser incompleto si los relays no conservan todos los eventos.

El resultado público aparece en el hilo y asknostr intenta enviar un recibo privado de finalización. En DM, el resultado privado también es el recibo. asknostr publica su lista de relays NIP-17 (`kind:10050`) automáticamente si no existe. Si el cliente usa NIP-04, la respuesta se envía por NIP-04 a sus relays NIP-65.

`/models` solo muestra los modelos definidos por el administrador en `AGENT_AVAILABLE_MODELS`. `/config/model N` guarda la selección por pubkey y se vuelve a validar contra esa lista para cada uso. En modo `credits`, cada respuesta IA tiene el precio administrativo explícito `AI_REPLY_PRICE_SATS`; sin un precio positivo el bot no inicia en ese modo. Los recibos NIP-57 con importe entero en sats se acreditan al pagador una sola vez; recibos fraccionarios solo se cuentan para transparencia. Un recibo es una declaración firmada del proveedor, no prueba independiente del pago.

Los modelos seleccionables se limitan a `AGENT_AVAILABLE_MODELS`; una preferencia se guarda por pubkey y se comprueba de nuevo contra esa lista. En modo `credits`, cada respuesta de IA cuesta `AI_REPLY_PRICE_SATS` (configurado por el administrador), y los recibos NIP-57 íntegros en sats se acreditan al remitente. Sin precio positivo el modo de créditos no arranca. Un recibo NIP-57 es una declaración firmada por el proveedor, no prueba independiente del pago.
