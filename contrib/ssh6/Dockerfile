FROM breeze-api:0.133.0-ssh5
USER root
COPY apply.mjs ssh6.diff /tmp/ssh6/
RUN node /tmp/ssh6/apply.mjs dist/index.cjs && rm -r /tmp/ssh6
USER hono
