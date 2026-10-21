-- 034: análisis local de los correos de un remitente frente a un objetivo (#795). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada. La usa
-- scripts/analizar-remitente.js (con SET ROLE mail_app); ningún workflow publicado la llama.
--
--   * mail.sender_analyses: una fila por correo, objetivo (su sha256), versión de prompt y modelo, con el resultado ya
--     validado (prompts/rem-v1: citas literales; lo que no tiene cita se descarta) y el sha256 de la entrada. Es la
--     caché: un correo ya analizado con la misma versión, modelo y objetivo no se vuelve a mandar a Ollama.
--   * mail.sender_syntheses: veredicto y ficha (prompts/rem-sint-v1) por sha256 de su entrada, para que regenerar el
--     informe no vuelva a llamar al modelo si las extracciones no cambian.
--   * El remitente no se guarda: se pasa como parámetro en cada ejecución.
--   * Nada de esto toca mail.emails, sus etiquetas ni mail.actions: la salida del modelo es inerte.
--   * mail_reader no lee estas tablas (los resultados contienen citas del correo).

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.sender_analyses (
    email_id             bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    objetivo_sha256      text NOT NULL CHECK (objetivo_sha256 ~ '^[0-9a-f]{64}$'),
    prompt_version       text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    model                text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
    objetivo             text NOT NULL CHECK (length(objetivo) BETWEEN 1 AND 300),
    status               text NOT NULL CHECK (status IN ('extraido', 'error')),
    input_sha256         text CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
    result               jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    tipo_contenido       text CHECK (tipo_contenido ~ '^[a-z_]{1,30}$'),
    porcentaje_contenido int CHECK (porcentaje_contenido BETWEEN 0 AND 100),
    utilidad             int CHECK (utilidad BETWEEN 0 AND 5),
    injection            boolean NOT NULL DEFAULT false,
    attempts             int NOT NULL DEFAULT 1,
    last_error           text CHECK (length(last_error) <= 500),
    duration_ms          int CHECK (duration_ms >= 0),
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (email_id, objetivo_sha256, prompt_version, model)
);

CREATE TABLE IF NOT EXISTS mail.sender_syntheses (
    cache_key      text PRIMARY KEY CHECK (cache_key ~ '^[0-9a-f]{64}$'),
    prompt_version text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    model          text NOT NULL CHECK (length(model) <= 200),
    result         jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    created_at     timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON mail.sender_analyses, mail.sender_syntheses FROM PUBLIC, mail_reader;
GRANT SELECT, INSERT, UPDATE ON mail.sender_analyses, mail.sender_syntheses TO mail_app;
