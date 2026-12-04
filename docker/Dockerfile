FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    TERM=xterm-256color \
    COLORTERM=truecolor \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    bash-completion \
    ca-certificates \
    cmake \
    coreutils \
    curl \
    default-jdk-headless \
    dnsutils \
    file \
    findutils \
    g++ \
    gcc \
    git \
    gnupg \
    grep \
    iproute2 \
    iputils-ping \
    less \
    lsof \
    make \
    nano \
    net-tools \
    perl \
    php-cli \
    procps \
    python3 \
    python3-pip \
    python3-venv \
    ruby \
    sudo \
    tar \
    unzip \
    util-linux \
    vim \
    wget \
    xz-utils \
    zip \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /root /home /tmp /etc /usr /var /opt \
    && chmod 1777 /tmp

COPY docker/entrypoint.sh /usr/local/bin/weblinux-entrypoint.sh
RUN chmod +x /usr/local/bin/weblinux-entrypoint.sh

WORKDIR /root
ENTRYPOINT ["/usr/local/bin/weblinux-entrypoint.sh"]
CMD ["/bin/sleep", "infinity"]
