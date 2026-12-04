import publication from '~/content/experience-articles/publication.json';
import type { ExperienceArticle } from './experience-article-model';

export const experienceArticlesPublished =
  publication.status === 'reviewed' || process.env.NODE_ENV !== 'production';

type ArticleLink = Pick<ExperienceArticle, 'slug' | 'title' | 'description'>;
let links: Map<string, ArticleLink> | undefined;

// Detail pages and MCP need only the published link, not all 700 article bodies.
export function experienceArticleSummary(experienceSlug: string): ArticleLink | undefined {
  if (!experienceArticlesPublished) return undefined;
  links ??= new Map(
    publication.articles.map(({ experienceSlug, articleSlug, title, description }) => [
      experienceSlug,
      { slug: articleSlug, title, description },
    ])
  );
  return links.get(experienceSlug);
}
