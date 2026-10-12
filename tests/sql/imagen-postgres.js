// Imagen del servicio postgres de docker-compose.yml (postgres:17-alpine con pgvector, #83) para las pruebas que
// arrancan un Postgres efímero con docker run. Si no existe en local, la construye desde docker/postgres
// (necesita Internet la primera vez) con la misma versión de pgvector que compose.
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');

module.exports = function imagenPostgres() {
  const compose = fs.readFileSync(path.join(RAIZ, 'docker-compose.yml'), 'utf8');
  const servicio = compose.match(/^ {2}postgres:\r?\n((?: {4}.*\r?\n|\s*#.*\r?\n|\s*\r?\n)*)/m)?.[1] ?? '';
  const imagen = servicio.match(/^ {4}image: (\S+)/m)?.[1];
  const version = servicio.match(/^ {8}PGVECTOR_VERSION: (\S+)/m)?.[1];
  if (!imagen) throw new Error('No encuentro la imagen del servicio postgres en docker-compose.yml');
  if (spawnSync('docker', ['image', 'inspect', imagen], { encoding: 'utf8' }).status !== 0) {
    console.log(`Construyendo ${imagen} (docker/postgres)...`);
    const r = spawnSync('docker', ['build', '-q', '-t', imagen, ...(version ? ['--build-arg', `PGVECTOR_VERSION=${version}`] : []),
      path.join(RAIZ, 'docker', 'postgres')], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`No se pudo construir ${imagen}:\n${r.stderr}`);
  }
  return imagen;
};
