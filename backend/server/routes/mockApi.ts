import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { INITIAL_MENU_ITEMS, INITIAL_SERVICES } from '../../../frontend/src/data/initialMenu.ts';
import { INITIAL_MENU_CATEGORIES } from '../../../frontend/src/data/menuCategories.ts';
import { validateEthiopianPhone, validateFeedbackPhone } from '../../../frontend/src/utils/ethiopianPhone.ts';
import { isValidEmailAddress } from '../../../frontend/src/utils/email.ts';
import type { HeroImage, MenuCategory, MenuItem, NewsPost, Order, Review, ServiceItem, Vacancy } from '../../../frontend/src/types/index.ts';

/**
 * In-memory API fallback used when PostgreSQL (DATABASE_URL) is not configured
 * or unreachable in the runtime environment. Preserves the public browsing,
 * cart/ordering, review, feedback, newsletter, and vacancy browsing flows.
 */
export function createMockApiRouter(): Router {
  const router = Router();

  const categories: MenuCategory[] = INITIAL_MENU_CATEGORIES.map((category) => ({ ...category }));
  const menuItems: MenuItem[] = INITIAL_MENU_ITEMS.map((item) => ({
    ...item,
    reviews: item.reviews ? item.reviews.map((review) => ({ ...review })) : [],
  }));
  const services: ServiceItem[] = INITIAL_SERVICES.map((service) => ({ ...service }));
  const heroImages: HeroImage[] = [
    {
      id: 'hero-image-1',
      image: '/GMHero1.png',
      heading: 'Traditional Ethiopian Food & Drinks',
      label: "Guansa Ma'ed · Authentic Ethiopian cuisine",
      orientation: 'landscape',
      width: 600,
      height: 288,
      borderRadius: 16,
    },
    {
      id: 'hero-image-2',
      image: '/GMHero2.png',
      heading: 'Our Menu',
      label: 'Food, coffee, and traditional drinks',
      orientation: 'landscape',
      width: 600,
      height: 288,
      borderRadius: 16,
    },
  ];
  const newsPosts: NewsPost[] = [];
  const readPostIds = new Set<string>();
  const vacancies: Vacancy[] = [];
  const readVacancyIds = new Set<string>();
  const orders: Order[] = [];
  const feedbackItems: Array<{
    id: string;
    fullName: string;
    phone: string;
    email: string | null;
    description: string;
    createdAt: string;
  }> = [];
  const subscribers = new Map<string, string>();

  const enrichMenuItem = (item: MenuItem) => {
    const category = categories.find((entry) => entry.id === item.category);
    return {
      ...item,
      menuType: category?.menuType ?? item.menuType ?? 'food',
      categoryName: category?.name ?? item.category,
      categoryNameAmharic: category?.nameAmharic ?? '',
    };
  };

  router.get('/menu', (_req, res) => {
    res.json({
      success: true,
      items: menuItems.map(enrichMenuItem),
    });
  });

  router.get('/menu/categories', (_req, res) => {
    res.json({
      success: true,
      categories,
    });
  });

  router.post('/menu/:id/reviews', (req, res) => {
    const { author, rating, comment } = (req.body ?? {}) as Record<string, unknown>;
    if (
      typeof author !== 'string' || !author.trim() ||
      typeof comment !== 'string' || !comment.trim() ||
      typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5
    ) {
      res.status(400).json({ success: false, message: 'A name, comment, and rating from 1 to 5 are required.' });
      return;
    }

    const index = menuItems.findIndex((item) => item.id === req.params.id);
    if (index === -1) {
      res.status(404).json({ success: false, message: 'Menu item not found.' });
      return;
    }

    const current = menuItems[index];
    const nextReview: Review = {
      id: `rev-${randomUUID()}`,
      author: author.trim(),
      rating,
      date: new Date().toISOString().slice(0, 10),
      comment: comment.trim(),
    };
    const nextReviews = [nextReview, ...(current.reviews ?? [])];
    const updated: MenuItem = {
      ...current,
      reviews: nextReviews,
      reviewCount: nextReviews.length,
      rating: Number((nextReviews.reduce((sum, entry) => sum + entry.rating, 0) / nextReviews.length).toFixed(1)),
    };
    menuItems[index] = updated;
    res.status(201).json({ success: true, item: enrichMenuItem(updated) });
  });

  router.get('/hero-images', (_req, res) => {
    res.json({ success: true, heroImages });
  });

  router.get('/services', (_req, res) => {
    res.json({ success: true, services });
  });

  router.get('/news', (_req, res) => {
    res.json({
      success: true,
      posts: newsPosts,
      readPostIds: [...readPostIds],
    });
  });

  router.post('/news/:id/read', (req, res) => {
    if (!newsPosts.some((post) => post.id === req.params.id)) {
      res.status(404).json({ success: false, message: 'News post not found.' });
      return;
    }
    readPostIds.add(req.params.id);
    res.json({ success: true, postId: req.params.id });
  });

  router.get('/vacancies', (_req, res) => {
    res.json({
      success: true,
      vacancies,
      readVacancyIds: [...readVacancyIds],
    });
  });

  router.post('/vacancies/:id/read', (req, res) => {
    if (!vacancies.some((vacancy) => vacancy.id === req.params.id)) {
      res.status(404).json({ success: false, message: 'Vacancy not found.' });
      return;
    }
    readVacancyIds.add(req.params.id);
    res.json({ success: true, vacancyId: req.params.id });
  });

  router.get('/content/read-state', (_req, res) => {
    res.json({
      success: true,
      readPostIds: [...readPostIds],
      readVacancyIds: [...readVacancyIds],
    });
  });

  router.post('/feedback', (req, res) => {
    const { fullName, phone, email, description } = (req.body ?? {}) as Record<string, unknown>;
    const phoneCheck = typeof phone === 'string' ? validateFeedbackPhone(phone) : { isValid: false };
    if (
      typeof fullName !== 'string' || !fullName.trim() ||
      typeof description !== 'string' || !description.trim() ||
      typeof phone !== 'string' || !phoneCheck.isValid ||
      (email !== undefined && email !== '' && (typeof email !== 'string' || !isValidEmailAddress(email)))
    ) {
      res.status(400).json({
        success: false,
        message: 'Provide your full name, a valid Ethiopian mobile number (09 or +251 9), and a description. If provided, the email address must be valid.',
      });
      return;
    }

    const feedback = {
      id: `feedback-${randomUUID()}`,
      fullName: fullName.trim(),
      phone: phoneCheck.normalized || phone.trim(),
      email: typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null,
      description: description.trim(),
      createdAt: new Date().toISOString(),
    };
    feedbackItems.unshift(feedback);
    res.status(201).json({ success: true, feedback });
  });

  router.post('/orders', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (
      typeof body.customerName !== 'string' || !body.customerName.trim() ||
      typeof body.phone !== 'string' || !body.phone.trim() ||
      !Array.isArray(body.items) || body.items.length === 0
    ) {
      res.status(400).json({
        success: false,
        message: 'Customer name, phone number, and at least one order item are required.',
      });
      return;
    }

    let totalAmount = 0;
    const orderItems: Order['items'] = [];
    for (const rawEntry of body.items) {
      if (!rawEntry || typeof rawEntry !== 'object' || !('item' in rawEntry)) {
        res.status(400).json({ success: false, message: 'The order contains an invalid item.' });
        return;
      }
      const entry = rawEntry as { item: { id?: unknown }; quantity?: unknown };
      const matched = menuItems.find((item) => item.id === String(entry.item?.id ?? ''));
      const quantity = Number(entry.quantity);
      if (!matched || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        res.status(400).json({ success: false, message: 'An order item is unavailable or has an invalid quantity.' });
        return;
      }
      totalAmount += matched.price * quantity;
      orderItems.push({ item: matched, quantity });
    }

    const diningOption = ['dine_in', 'pickup', 'delivery'].includes(String(body.diningOption))
      ? (String(body.diningOption) as Order['diningOption'])
      : 'dine_in';

    const order: Order = {
      orderId: typeof body.orderId === 'string' && body.orderId.trim() ? body.orderId.trim() : `order-${randomUUID()}`,
      customerName: body.customerName.trim(),
      phone: body.phone.trim(),
      email: typeof body.email === 'string' && body.email.trim() ? body.email.trim().toLowerCase() : undefined,
      description: typeof body.description === 'string' ? body.description.slice(0, 2000) : '',
      diningOption,
      deliveryAddress: typeof body.deliveryAddress === 'string' ? body.deliveryAddress.slice(0, 500) : undefined,
      items: orderItems,
      totalAmount,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    orders.unshift(order);
    res.status(201).json({ success: true, order });
  });

  router.post('/vacancies/:id/applications', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const phoneCheck = typeof body.phone === 'string' ? validateEthiopianPhone(body.phone) : { isValid: false };
    if (typeof body.fullName !== 'string' || !body.fullName.trim() || !phoneCheck.isValid) {
      res.status(400).json({ success: false, message: 'Please provide valid applicant details.' });
      return;
    }
    res.status(404).json({ success: false, message: 'This vacancy is no longer accepting applications.' });
  });

  router.get('/newsletter/subscribers', (_req, res) => {
    res.json({ success: true, count: subscribers.size });
  });

  router.post('/newsletter/subscribe', (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email)) {
      res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
      return;
    }
    if (subscribers.has(email)) {
      res.status(409).json({
        success: false,
        isDuplicate: true,
        message: 'This email is already subscribed.',
        count: subscribers.size,
      });
      return;
    }
    subscribers.set(email, new Date().toISOString());
    res.status(201).json({
      success: true,
      message: 'Thank you for subscribing!',
      count: subscribers.size,
    });
  });

  // Unauthenticated check returns 401 so the client cleanly stays signed out without errors.
  router.get('/auth/me', (_req, res) => {
    res.status(401).json({ success: false, message: 'Not signed in.' });
  });

  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      restaurant: "Guansa Ma'ed ጓንሳ ማዕድ",
      database: 'in-memory',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  router.use((_req, res) => {
    res.status(503).json({
      success: false,
      message: 'This administrative feature requires a connected PostgreSQL database (DATABASE_URL).',
    });
  });

  return router;
}
