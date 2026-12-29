FROM breeze-api:0.133.0-ssh6
USER root
COPY apply.mjs ssh7.diff /tmp/ssh7/
RUN node /tmp/ssh7/apply.mjs dist/index.cjs && rm -r /tmp/ssh7
USER hono
