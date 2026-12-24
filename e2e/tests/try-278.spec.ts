import { rename } from "node:fs/promises";
import { join } from "node:path";
import { makeFiles } from "../support/files";
import { expect, test } from "../support/test";

const MODE = process.env.MODE;
test.use({ connectionLossExpected: true });

test("the page is answered after the drive is gone", async ({ phone, saveDir, scratch }) => {
  const folder = join(scratch, "docs");
  await makeFiles(folder, { "a.txt": 5 });
  const gone = () => rename(saveDir, `${saveDir}-elsewhere`);
  if (MODE === "none") {
    phone.page.on("response", (response) => {
      if (response.url().endsWith("/api/transfers")) void gone();
    });
  } else {
    let first = true;
    await phone.page.route(
      "**/chunks",
      async (route) => {
        if (first) await gone();
        first = false;
        await route.continue();
      },
      MODE === "off" ? { times: 1 } : {},
    );
  }
  await phone.chooseFolder(folder);
  await expect(phone.transfer("docs")).toContainText("can’t be reached");
  for (let i = 0; i < 2; i++) {
    await phone.page.waitForResponse(/\/api\/state$/, { timeout: 8000 });
  }
});
