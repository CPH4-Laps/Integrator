# Clasificador clásico entrenable y guía por párrafos (#976). Perfil "ml" de docker-compose.yml; se usa con
# scripts\ml.ps1 (docker compose run --rm: no queda corriendo). Solo ruedas binarias con hash fijado, sin compiladores.
FROM python:3.12-slim@sha256:a0f57064cbdcd6285fa45f51237ab0b35ea8ebaed06a1f5973e89e19dfb86704 AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONIOENCODING=utf-8 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=2

COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-compile --require-hashes --only-binary=:all: -r /tmp/requirements.txt \
    && find /usr/local/lib/python3.12/site-packages -type d \( -name tests -o -name __pycache__ \) -prune -exec rm -rf {} + \
    && rm -f /tmp/requirements.txt \
    && useradd --system --uid 10976 --home-dir /nonexistent --shell /usr/sbin/nologin ml

WORKDIR /app
COPY mailhub_ml /app/mailhub_ml

# Etapa de pruebas (pytest con datos fake): la construye y ejecuta scripts\ml.ps1 -Pruebas (docker build --target pruebas).
FROM base AS pruebas
COPY requirements-pruebas.txt /tmp/requirements-pruebas.txt
RUN pip install --no-compile --require-hashes --only-binary=:all: -r /tmp/requirements-pruebas.txt && rm -f /tmp/requirements-pruebas.txt
COPY tests /app/tests
USER ml
ENTRYPOINT ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "/app/tests"]

FROM base AS uso
USER ml
ENTRYPOINT ["python", "-m", "mailhub_ml"]
CMD ["--help"]
