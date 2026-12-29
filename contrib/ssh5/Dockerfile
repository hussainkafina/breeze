ARG BASE
FROM ${BASE}
ARG ORG_ID
USER root
COPY apply.mjs ssh4.diff ssh5.diff /tmp/ssh5/
RUN node /tmp/ssh5/apply.mjs dist/index.cjs && rm -r /tmp/ssh5
ENV TUNNEL_KEEP_OPEN_ORGS=${ORG_ID}
USER hono
