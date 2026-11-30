"use client";

import { safeDecode } from "@/lib/safeUrl";
import { useParams } from "next/navigation";
import { workspaceId } from "../../../../../../recipes/workspace";
import { RecipeEditor } from "../../recipe-editor";

export default function EditRecipePage() {
  const { slug } = useParams<{ slug: string }>();
  return <RecipeEditor recipeId={workspaceId(safeDecode(slug))} />;
}
