Type a username, a password of at least 12 characters, and the **Setup code**, then choose **Create owner account**.

The one-time setup code proves you have access to the machine's terminal, so nobody else can claim a fresh install first. It was printed in the terminal when the keys were made. Once your owner account exists, the code stops working.

**Can't find the code?** On the machine Boss Man runs on, go into the folder with `images.env` and run this. It prints the same code again and changes nothing:

```sh Run in the folder with images.env
docker compose --env-file images.env -f docker-compose.images.yml run --rm setup
```

There is only one owner account, and it controls every company on the server. The setup wizard opens next. Carry on with [Your first company and task](/guides/first-company-and-ticket).
