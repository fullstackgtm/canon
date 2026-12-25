import * as basePages from "../../recipes/_basePages.generated.ts";
import * as actions from "../../recipes/actions.ts";
import * as catalog from "../../recipes/catalog.ts";
import * as dataQuery from "../../recipes/dataQuery.ts";
import * as layoutTree from "../../recipes/layoutTree.ts";
import * as page from "../../recipes/page.ts";

/** The recipe files a list or record page loads at rest, under the names components import them by. */
export const recipeModules: Record<string, unknown> = {
  "../../../recipes/_basePages.generated": basePages,
  "../../../recipes/actions": actions,
  "../../../recipes/catalog": catalog,
  "../../../recipes/dataQuery": dataQuery,
  "../../../recipes/layoutTree": layoutTree,
  "../../../recipes/page": page,
};
