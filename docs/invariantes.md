# Invariantes de los asíncronos (#822)

`scripts\verificar-invariantes.ps1` ejecuta `sql\invariantes.sql` contra el stack real y dice, invariante a invariante, si las colas y reservas asíncronas están sanas. Es de **solo lectura**: SQL por stdin, sesión con `default_transaction_read_only = on`, transacción `READ ONLY` que se deshace (cada sentencia se corta a los 55 s; con 4 cuentas Gmail tarda ~30 s, #926) y, si la sesión no fuera de solo lectura, no consulta nada y sale con 3. No lee contenido: solo devuelve números, nombres fijos, la cuenta como `#id` y el id del workflow. Usa el usuario del contenedor de Postgres porque `mail_reader` no lee las colas ni las tablas de n8n.

```powershell
.\scripts\verificar-invariantes.ps1                  # tabla con colores
.\scripts\verificar-invariantes.ps1 -Json            # para el vigilante o el panel
.\scripts\verificar-invariantes.ps1 -SinInstantanea  # no compara ni guarda nada en %TEMP%
node tests\qa\probar-invariantes.js [--stack]        # prueba estática; --stack la ejecuta contra el stack (solo lectura)
```

Código de salida: **0** todo OK, **1** algún AVISO, **2** algún FALLO, **3** no se pudo ejecutar. Tarda unos 5 s. Severidad `alta` es que puede dar FALLO; `media`, que como mucho da AVISO.

**En Grafana** (#843): `obs.invariantes()` (migración 041) devuelve las mismas filas al rol de solo lectura `mail_grafana`; las muestra el panel «Salud mailhub» y la alerta «Invariantes en FALLO» la evalúa cada 15 min (la consulta tarda unos 9 s) ([docs/observabilidad.md](observabilidad.md)). Sin la fila de sesión ni la comparación con la ejecución anterior. Es una copia del SQL: si cambias `sql\invariantes.sql`, cambia también la función en una migración nueva.

**Colas con tendencia** (`umbral = tendencia`): la ejecución se compara con la anterior, guardada en `%TEMP%\mailhub-invariantes-mailhub.json`. Si la anterior tiene entre `-MinutosEstancado` (10 por defecto) y 24 h y la cola no ha bajado, sale AVISO. Una instantánea más reciente se conserva como referencia, así que ejecutar la suite cada minuto compara con la de hace al menos 10 min. Una cola que no baja durante el tope de 24 h o con las reglas en pausa es esperable: mira `historico_*` y `reglas_no_activas` antes de tocar nada.

## Invariantes y qué mirar

| Invariante | Aviso / fallo | Qué significa si salta |
|---|---|---|
| `sesion_escribible` | fallo ≥ 1 | La sesión no era de solo lectura: no se ha consultado nada. |
| `acciones_reserva_doble` | fallo ≥ 1 | Dos acciones iguales del mismo correo en `running` a la vez (menos de 15 min): `claim_actions` ha repartido el mismo trabajo dos veces. |
| `ia_reserva_doble_16_y_17`, `ia_reserva_doble_mismo_tramo` | fallo ≥ 1 | Un correo reservado (`en_curso` de menos de 15 min) por 16 y 17 a la vez, o dos veces en el mismo tramo. |
| `leases_16_y_17_a_la_vez` | fallo ≥ 2 | Los leases `interesantes` y `taxonomia` vigentes a la vez: falla `mail.try_lease_exclusivo` (038). |
| `lease_vigente_excesivo` | fallo ≥ 1 | Un lease de `mail.batch_runs` acaba en más de 240 min (máximo de `try_lease`). |
| `lotes_sin_terminar` | aviso ≥ 1 | Lease caducado de un lote cuyo último arranque no terminó: la ejecución murió a medias. |
| `acciones_running_15min` | fallo ≥ 1 | Acciones en `running` hace más de 15 min: 04 no las ha recuperado (¿cola parada?). |
| `adjuntos_reserva_min`, `ia_reserva_min`, `historico_pedido_min` | aviso ≥ 30–31, fallo ≥ 120 | Minutos de la reserva más antigua (`scanning`/`extracting`, `en_curso`, `pedido`) que nadie ha liberado ni recuperado. |
| `reenvios_hechos` | aviso ≥ 1; fallo ≥ 1 con los reenvíos desactivados | Algún `forward` en `done` (D35). |
| `reenvios_sin_veredicto_limpio` | fallo ≥ 1 | Un `forward` en `running` o `done` con adjuntos sin registrar o sin veredicto limpio (modo estricto). |
| `reenvios_m365` | fallo ≥ 1 | Un `forward` de una cuenta M365 que no está bloqueado (M365 no reenvía). |
| `acciones_pendientes_min` | aviso ≥ 30, fallo ≥ 360 | Minutos de la acción `pending` más antigua de una cuenta activa. |
| `acciones_error_reintentables_30min` | aviso ≥ 1 | Errores con reintentos (< 3) que 04 no ha vuelto a tomar en 30 min. |
| `borrados_gmail_con_acciones_vivas` | fallo ≥ 1 | Acciones vivas sobre correos marcados como borrados en Gmail hace más de 10 min (deberían estar canceladas). |
| `acciones_reintentos_altos` | aviso ≥ 1 | `mark_read`, `archive` o `add_labels` de reglas con error transitorio y 6 intentos o más (045): se siguen reintentando cada 6 h, pero algo lleva horas fallando (credencial, red o cuota). Mira `last_error` en el panel. |
| `acciones_no_repetibles_en_error` | aviso ≥ 1 | `forward`, borradores o filtros con error transitorio tras 3 intentos: no se repiten solos (podrían duplicarse). Revísalos y hazlos a mano si hace falta. |
| `outlook_acciones_bloqueadas_7d` | fallo ≥ 1 | Acciones de una cuenta Outlook fuera de la lista blanca (051, #902) bloqueadas en los últimos 7 días: algo intentó mover, archivar, reenviar, crear borradores o marcar como leído sin el ajuste. No se hizo nada en el buzón; busca de dónde vino (regla, agente, MCP). |
| `outlook_acciones_no_permitidas_hechas` | fallo ≥ 1 | Acciones de Outlook que no son de categorías ni `mark_read` en `running` o `done`: no debería pasar nunca (la base, 03 y 04 las bloquean). |
| `etiquetas_24h #id` | aviso = tope, fallo > tope | Acciones de etiquetas en 24 h frente al tope de la cuenta, `mail.gmail_labels_daily_cap(cuenta)`: el global (3000) o el temporal vigente de `mail.gmail_labels_cap_temp` (042). |
| `freno_24h #id` | aviso ≥ 270, fallo ≥ 301 | Acciones de reglas en 24 h frente al freno de 300. |
| `antivirus_caido_min` | aviso ≥ 1, fallo ≥ 60 | Minutos con `mail.av_service` caído. |
| `adjuntos_limpios_sin_antivirus` | fallo ≥ 1 | Adjunto `clean`, `extracting` o `extracted` sin `av_scanned_at`. |
| `adjuntos_pendientes_min` | aviso ≥ 31, fallo ≥ 240 | Minutos del adjunto `pending` más antiguo (09 no escanea). |
| `adjuntos_en_error` | aviso ≥ 1 | Adjuntos en `error`. Desde la 045, los de causa transitoria o interna (`escaneo_fallido`, `sin_binario`, `extraccion_fallida`, `ocr_fallido`, `vision_fallida`) vuelven solos a `pending` (15 min, 60 min y luego 6 h; 5 vueltas); `integridad` es final. Mira `status_reason`. |
| `adjuntos_error_reintentos_agotados` | aviso ≥ 1 | Adjuntos en error reintentable que ya no se reintentan: 5 vueltas agotadas (`mail.attachment_retries`) o sin binario. Revisa el servicio (antivirus, Tika, Ollama) y, cuando esté bien, borra su fila de `mail.attachment_retries` para darles otras 5. |
| `adjuntos_binarios_vaciados_retencion` | fallo ≥ 1 (con `plazos`, aviso ≥ 1) | Adjuntos con `binary_purged_at`: binarios vaciados por la retención de 14. Con `mail.settings.attachments_binary_retention` en `indefinida` (066, #988, por defecto) no debería haber ninguno: comprueba el ajuste y la función `mail.expired_attachment_files`, y recupera el binario de la copia diaria (`-diaria-adjuntos.tar` o `-diaria-cuarentena.tar`) o del buzón. |
| `correos_adjuntos_sin_registrar_30min` | aviso ≥ 1 | Correos con adjuntos que 08 no ha registrado en 30 min. |
| `trozos_de_adjuntos_no_extraidos` | fallo ≥ 1 | Trozos de un adjunto que no está `extracted` (nunca se vectoriza sin veredicto). |
| `correos_duplicados` | fallo ≥ 1 | Más de un correo con el mismo (proveedor, cuenta, message_id). |
| `extracciones_huerfanas`, `trozos_huerfanos` | fallo ≥ 1 | Extracciones o trozos sin su correo o adjunto, o trozos con fuente y adjunto incoherentes. |
| `adjuntos_extraidos_sin_metodo`, `trozos_sin_vector` | aviso ≥ 1 | Extracción sin método o trozo sin embedding. |
| `correos_sin_trozos_6h` | aviso ≥ 1 | Correos con texto ingeridos hace más de 6 h sin trozos ni descarte en `embedding_skips`. |
| `embeddings_pendientes` | tendencia | Lo que falta vectorizar (`mail.embedding_pending`). |
| `historico_errores_seguidos #id` | aviso ≥ 3, fallo ≥ 10 | Errores seguidos del histórico de esa cuenta. |
| `historico_reintento_lejano_min #id` | aviso ≥ 30, fallo ≥ 61 | Minutos hasta el siguiente reintento (el máximo de la 026 es 60). |
| `historico_omitidos #id` | aviso ≥ 1 | Ids omitidos. Desde la 045 ningún id pasa a `omitido` (se reintenta con espera creciente); si aparece alguno, algo los ha escrito por fuera de las funciones. |
| `historico_ids_muchos_intentos #id` | aviso ≥ 1 | Ids pedidos 6 veces o más que no llegan (045: 2, 5, 15 y 60 min y luego cada 6 h). Solo pasan a `borrado` si tras 3 intentos no aparecen en el barrido completo del buzón (no están en Gmail, como un 404). |
| `historico_reconciliacion_h #id` | aviso ≥ 13 | Horas desde la última reconciliación del correo nuevo de una cuenta con el histórico terminado (045, cada 6 h con `after:`). Con las reglas en pausa no avanza. |
| `carpetas_outlook_errores_seguidos #id` | aviso ≥ 3 | Lecturas seguidas fallidas del inventario de carpetas de Outlook (051, solo lectura). Mira el último error en el panel (credencial o `Retry-After` de Graph). |
| `historico_parado_min #id` | aviso ≥ 10, fallo ≥ 60 | Minutos sin un paso del histórico sin terminar (su disparador es cada 2 min). |
| `historico_terminado_con_pendientes #id` | aviso ≥ 1 | Histórico terminado con ids `pendiente` o `pedido`. |
| `historico_pendientes #id`, `etiquetas_por_encolar #id` | tendencia | Ids por importar y correos con etiquetas por encolar. |
| `reglas_no_activas` | aviso ≥ 1 | Reglas en simulacro o en pausa: etiquetas e histórico no avanzan. |
| `etiquetas_fallidas_sin_aplicar_25h` | aviso ≥ 1 | Correos con un `add_labels` de mailhub fallido sin remedio hace más de 25 h que siguen sin esa etiqueta y sin otro en cola: el plan (`gmail_label_plan`) debería haberlo vuelto a encolar. |
| `copia_ultima_buena_h` | aviso ≥ 26, fallo ≥ 50 | Horas desde la última copia diaria buena (`obs.copias`, `scripts\copia-diaria.ps1`); 99999 si no hay ninguna. Mira `backups\copia-diaria.log` y el último resultado de la tarea «mailhub copia diaria». |
| `copia_ultima_fallida` | fallo ≥ 1 | La última copia diaria falló: `backups\COPIA-FALLIDA.txt` tiene la hora y el error técnico. Las copias anteriores no se han borrado. |
| `n8n_en_curso_max_min` | aviso ≥ 15, fallo ≥ 30 | Minutos de la ejecución de n8n en curso más antigua. |
| `n8n_errores_1h` | aviso ≥ 1, fallo ≥ 10 | Ejecuciones en `error` o `crashed` en la última hora (el detalle, en Executions de n8n). |
| `n8n_ultima_ejecucion_min <workflow>` | aviso ≥ 3p+5, fallo ≥ 10p+30 | Minutos desde la última ejecución por disparador de un workflow publicado; p es su disparador programado más frecuente. |
| `lease_latido_min <lease>` | aviso ≥ 50 (13) o 45 (16, 17), fallo ≥ 240 | Minutos desde que el tramo tomó su lease, si un workflow publicado lo usa. |
| `registro_errores_fallido_24h` | aviso ≥ 1 | Ejecuciones con error del propio `18 Registro de errores` (`mhRegistroErr018`) en 24 h: esos fallos de los 00 no llegaron a `mail.n8n_errors`. Mira en Executions solo el nodo y el tipo de error. |

Para ver el detalle de una invariante, usa la consulta de su fila en `sql\invariantes.sql` en una transacción `READ ONLY`, sin seleccionar columnas de contenido.
