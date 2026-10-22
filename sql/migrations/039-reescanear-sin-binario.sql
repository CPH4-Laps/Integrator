-- 039: devuelve a "pending" los adjuntos que la fase 09 del 00 cerró en error/sin_binario por el emparejamiento de
-- ítems de los lotes de 2 o más (#823, #824), para que 09 los escanee de nuevo. La aplica scripts/migrate.ps1 como
-- superusuario: el trigger attachments_guard (019) solo deja borrar el veredicto anterior (av_scanned_at, av_engine,
-- av_signature) al antivirus o al superusuario.
--
-- Idempotente: solo toca filas error/sin_binario con storage_path igual al sha256 (08 nombra así el binario). Si el
-- binario de alguna no está o no cuadra, 09 la vuelve a cerrar en error (sin_binario o integridad): falla cerrado.
-- finish_attachment sustituyó el motivo de filtro de las imágenes inline por sin_binario; se recalcula con las reglas
-- de «Construir registro» de 08 (tracking_pixel e icon; repeated_logo no, depende del historial) para que, con
-- veredicto limpio, vuelvan a quedar skipped sin extracción ni IA.
-- Sin deshacer: el estado anterior (error sin escanear) no aporta nada que recuperar.

\set ON_ERROR_STOP on

WITH reencolados AS (
    UPDATE mail.attachments a
       SET status        = 'pending',
           status_reason = CASE
               WHEN NOT a.is_inline OR coalesce(a.detected_mime, '') NOT LIKE 'image/%' THEN NULL
               WHEN a.size_bytes < 2048 OR (a.width_px <= 2 AND a.height_px <= 2) THEN 'tracking_pixel'
               WHEN a.width_px IS NOT NULL AND a.height_px IS NOT NULL
                    AND (greatest(a.width_px, a.height_px) < 64
                         OR (a.width_px <= 200 AND a.height_px <= 200 AND a.size_bytes < 20480)) THEN 'icon'
           END,
           attempts      = 0,
           last_error    = NULL,
           av_scanned_at = NULL,
           av_engine     = NULL,
           av_signature  = NULL,
           updated_at    = now()
     WHERE a.status = 'error'
       AND a.status_reason = 'sin_binario'
       AND a.storage_path IS NOT NULL
       AND a.storage_path = a.sha256
    RETURNING a.id
)
SELECT count(*) AS reencolados FROM reencolados \gset
\echo 039: :reencolados adjuntos error/sin_binario devueltos a pending
