Find the machine's address on your network:

```sh Run on the machine
hostname -I
```

It prints one or more addresses. Use the first one, usually starting `192.168.` or `10.`. Ignore any starting `172.`, which belong to Docker. In your browser, open `http://` and that address followed by `:3100`, for example `http://192.168.1.20:3100`.
