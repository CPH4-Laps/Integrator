# Postgres 17 de siempre (Alpine, musl) con pgvector compilado encima.
# Misma base que la imagen anterior: el volumen pg_data se reutiliza sin volcar ni restaurar
# (mismo formato de datos y mismas collations). Internet solo hace falta al construir.
FROM postgres:17-alpine

ARG PGVECTOR_VERSION=0.8.7

# OPTFLAGS="" evita -march=native: la imagen funciona en cualquier CPU x86-64 o arm64.
# with_llvm=no: sin bitcode para JIT (la base no trae clang).
RUN apk add --no-cache --virtual .build-deps build-base git \
 && git clone --branch "v${PGVECTOR_VERSION}" --depth 1 https://github.com/pgvector/pgvector.git /tmp/pgvector \
 && cd /tmp/pgvector \
 && make OPTFLAGS="" with_llvm=no \
 && make install with_llvm=no \
 && cd / \
 && rm -rf /tmp/pgvector \
 && apk del .build-deps

LABEL org.opencontainers.image.title="mailhub-postgres" \
      org.opencontainers.image.description="postgres:17-alpine con pgvector ${PGVECTOR_VERSION}"
