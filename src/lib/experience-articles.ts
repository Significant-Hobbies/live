import { EXPERIENCE_ARTICLES as articleDocuments } from '~/content/experience-articles';
import { experienceArticlesPublished } from './experience-article-summary';
import targetsJson from '~/content/experience-article-targets.json';
import type { ExperienceArticle, ExperienceArticleTarget } from './experience-article-model';

const EXPERIENCE_ARTICLE_TARGETS = targetsJson as ExperienceArticleTarget[];
const EXPERIENCE_ARTICLES = experienceArticlesPublished ? articleDocuments : [];
const targets = new Map(
  EXPERIENCE_ARTICLE_TARGETS.map((target) => [target.experienceSlug, target])
);
const byExperience = new Map(
  EXPERIENCE_ARTICLES.map((article) => [article.experienceSlug, article])
);

export function experienceArticleTarget(experienceSlug: string) {
  return targets.get(experienceSlug);
}

export function experienceArticle(experienceSlug: string) {
  return byExperience.get(experienceSlug);
}

export { EXPERIENCE_ARTICLES };
export { experienceArticlePath } from './experience-article-model';
