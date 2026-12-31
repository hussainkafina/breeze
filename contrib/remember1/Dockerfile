FROM breeze-web:0.133.0-ssh1
USER root
RUN rm -r dist
ADD --chown=astro:nodejs web-dist.tar.xz ./
USER astro
