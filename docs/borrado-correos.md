# Borrado de correos (#997): funcionalidad lista, **BORRADO NO EJECUTADO**

Pedido del usuario (18-dic-2026): implementar el borrado **sin ejecutarlo**, y usar una IA para revisión **después**.

Esta entrega **no** manda correos a la papelera, **no** llama a Gmail ni a Graph, **no** importa el workflow 19 en el stack real y **no** aplica la migración 068 en el MVP congelado.

Relación con otras historias: [#670](https://github.com/CPH4-Laps/Integrator/issues/670) (papelera en el ejecutor 04) sigue abierta y depende de #669. Esta historia no la sustituye. Outlook tiene carpetas intocables desde la migración 051 (#902).

## Interruptores (apagados)

| Ajuste | Valor por defecto | Quién lo cambia |
|---|---|---|
| `mail.settings.delete_mode` | `off` (`prueba` / `activo` reservados) | solo el superusuario |
| `mail.settings.delete_execution_lock` | `on` | solo el superusuario |
| `mail.accounts.delete_enabled` | `false` en todas las cuentas | solo el superusuario |

`mail_app` y `mail_reader` no escriben `mail.settings`. Un trigger impide que un rol que no sea superusuario cambie `delete_enabled`.

Consulta prevista (cuando el coordinador despliegue): `.\scripts\borrar-correos.ps1`.

## Cola

`mail.delete_candidates` guarda un candidato por correo. Estados: `propuesto`, `revisado`, `aprobado`, `rechazado`, `ejecutado`. En esta entrega **ninguna fila puede pasar a `ejecutado`**: el trigger lo rechaza.

Campos para la revisión IA posterior (sin llamar al modelo ahora): `motivo`, `score`, `revisado_por`, `revisado_en`. `mail.delete_ai_review_stub()` devuelve desactivado.

## Criterios de propuesta

`mail.delete_propose(limite, dry_run)`:

- etiqueta local `candidato-papelera`
- recibido hace más de 30 días
- no `STARRED`, no bandera ni anclado en Outlook
- sin etiquetas `banco`, `factura`, `seguridad`, `sospechoso-banco`
- sin adjuntos
- no está ya en `mail.gmail_deleted`
- como mucho 50 por llamada

`dry_run` por defecto es `true`: no inserta. El workflow `workflows/pendientes/19-proponer-borrado.json` (`mhPropBorrado019`, `active: false`) solo llama a la función en seco.

## Ejecución bloqueada

`mail.delete_execute(id)` siempre devuelve `ejecutado: false`. Comprueba, en este orden: modo `off`, candado `on`, modo distinto de `activo`, cuenta con `delete_enabled = false`, falta de `revisado_por` `humano:…`, Outlook (carpetas intocables), cuenta `m365` (nunca reenvía; tampoco se borra aquí). Aunque todos los interruptores se forzaran, esta entrega aborta igual y no inserta `trash`/`delete` en `mail.actions` (esa acción ni siquiera está en el CHECK de 051).

Gmail, en una historia futura y con aprobación: como mucho papelera (`POST .../messages/{id}/trash`), nunca borrado definitivo. Outlook/M365: hoy solo propuesta local; mover a `deleteditems` exigiría levantar la política 051.

## Qué falta para la revisión con IA

1. Historia nueva que llame al modelo local (Ollama) sobre los candidatos `propuesto`, rellene `motivo`/`score`/`revisado_por`/`revisado_en` y deje el estado en `revisado`. Sin aprobar ni ejecutar.
2. Aprobación humana (`mail.delete_human_decide`, solo superusuario).
3. Decisión explícita de levantar `delete_execution_lock` y de implementar el `trash` de Gmail. Outlook requeriría otra decisión sobre carpetas.
4. Despliegue en el stack real: solo el coordinador, con copia previa.

## Despliegue

Pendiente de desplegar en el stack real (MVP congelado). Pasos cuando lo autorice el coordinador: copia de seguridad, `.\scripts\migrate.ps1` (solo 068), **no** importar ni publicar el workflow 19. El 04 no cambia.
