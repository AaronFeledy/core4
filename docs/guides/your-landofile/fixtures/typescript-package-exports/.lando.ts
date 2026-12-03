import { defineLandofile } from "@lando/sdk";
import { appName } from "fixture-exports";

export default defineLandofile({
  name: appName,
  services: {
    web: {
      type: "node:22",
      primary: true,
    },
  },
});
