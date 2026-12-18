# The Linux Host of the Docker tests (test/docker-sshd.ts). Build it with `pnpm test:image`.
FROM debian:bookworm-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server sudo procps \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && install -d -m 0700 /root/.ssh \
 && useradd -m -s /bin/bash -G sudo pwuser \
 && echo 'pwuser:Pw-Test-123' | chpasswd \
 && useradd -m -s /bin/bash -p '*' keyuser \
 && install -d -o keyuser -g keyuser -m 0700 /home/keyuser/.ssh \
 && useradd -o -u 0 -g 0 -d /root -M -s /bin/bash -p '*' toor \
 && printf 'PasswordAuthentication yes\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/test.conf
CMD ["/usr/sbin/sshd", "-D", "-e"]
