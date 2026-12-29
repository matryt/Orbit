FROM alpine:3.24.4

RUN apk add --no-cache openssh-server openssh-sftp-server openssh-keygen \
    && adduser -D orbit \
    && echo 'orbit:orbit-password' | chpasswd

COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["sh", "/entrypoint.sh"]
