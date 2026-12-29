FROM alpine:3.24.4

RUN apk add --no-cache openssh-server openssh-sftp-server openssh-keygen sudo \
    && adduser -D orbit \
    && echo 'orbit:orbit-password' | chpasswd \
    # sudo without a password
    && adduser -D orbit-admin \
    && echo 'orbit-admin:orbit-password' | chpasswd \
    && echo 'orbit-admin ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/orbit-admin \
    # sudo with a password
    && adduser -D orbit-wheel \
    && echo 'orbit-wheel:orbit-password' | chpasswd \
    && addgroup orbit-wheel wheel \
    && echo '%wheel ALL=(ALL) ALL' > /etc/sudoers.d/wheel

COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["sh", "/entrypoint.sh"]
