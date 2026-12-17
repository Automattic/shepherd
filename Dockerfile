FROM oven/bun:1-debian

# gh comes from the GitHub CLI apt repository. The Debian package is more than a year behind it.
ADD --chmod=644 https://cli.github.com/packages/githubcli-archive-keyring.gpg /etc/apt/keyrings/githubcli-archive-keyring.gpg

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates \
	&& echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
		> /etc/apt/sources.list.d/github-cli.list \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends gh \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/shepherd-entrypoint.sh
COPY public/ public/
COPY src/ src/
COPY web/ web/

# The server must listen on all addresses so Docker can forward the published port to it.
# In a container, a loopback address is the container. A host's `proxy` in config.json names a
# proxy on the computer that runs Docker, so the server reads a loopback address there as this name.
ENV SHEPHERD_BIND_ADDRESS=0.0.0.0 \
	SHEPHERD_PROXY_LOOPBACK=host.docker.internal

EXPOSE 5050

USER bun

ENTRYPOINT ["shepherd-entrypoint.sh"]
CMD ["bun", "src/server.ts"]
