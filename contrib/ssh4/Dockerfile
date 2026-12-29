FROM breeze-api:0.133.0-ssh3
USER root
COPY apply.mjs index.diff /tmp/ssh4/
RUN node /tmp/ssh4/apply.mjs /tmp/ssh4/index.diff dist/index.cjs && rm -r /tmp/ssh4
USER hono
