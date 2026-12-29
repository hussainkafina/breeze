FROM breeze-api:0.133.0-ssh2
USER root
COPY apply.mjs index.diff /tmp/ssh3/
RUN node /tmp/ssh3/apply.mjs /tmp/ssh3/index.diff dist/index.cjs && rm -r /tmp/ssh3
USER hono
