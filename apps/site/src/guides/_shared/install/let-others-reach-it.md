By default Boss Man listens only on the machine itself, so a browser on your laptop cannot open it. This line adds two settings to the end of `images.env`, with no text editor:

```sh Run in the boss-man folder
printf '\nBOSSMAN_BIND=0.0.0.0\nBOSSMAN_INSECURE_COOKIES=1\n' >> images.env
```

- `BOSSMAN_BIND=0.0.0.0` shows the web page on every address of the machine
- `BOSSMAN_INSECURE_COOKIES=1` lets you sign in on a page that is not encrypted (plain `http://`) (remove it once you use HTTPS)

Keep the port off the internet.

:::worked
`tail -2 images.env` prints the two lines.
:::
