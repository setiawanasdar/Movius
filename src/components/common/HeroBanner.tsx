import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Play, Bookmark, BookmarkCheck, ChevronLeft, ChevronRight, Info } from 'lucide-react';
import type { CatalogItem } from '../../types/movie';
import { RatingBadge } from './RatingBadge';
import { GenreChip } from './GenreChip';
import { useWatchlistStore } from '../../stores/useWatchlistStore';
import { HeroBannerSkeleton } from './LoadingSkeleton';
import { getPosterUrl, DEFAULT_POSTER_FALLBACK, cleanSlug, isMovieItem } from '../../utils/formatters';

interface HeroBannerProps {
  items: CatalogItem[];
  loading?: boolean;
}

export const HeroBanner: React.FC<HeroBannerProps> = ({ items, loading = false }) => {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [backdropFailed, setBackdropFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const { isInWatchlist, toggleWatchlist } = useWatchlistStore();

  const featuredItems = items.slice(0, 5);
  const current = featuredItems[currentIndex] || items[0];

  useEffect(() => {
    setBackdropFailed(false);
    setPosterFailed(false);
  }, [current?.slug]);

  useEffect(() => {
    if (featuredItems.length <= 1) return;
    const timer = setInterval(() => {
      setCurrentIndex((prev) => (prev + 1) % featuredItems.length);
    }, 8000);
    return () => clearInterval(timer);
  }, [featuredItems.length]);

  if (loading || !current) {
    return <HeroBannerSkeleton />;
  }

  const slug = cleanSlug(current.slug);
  const isMovie = isMovieItem(current);
  const isSaved = isInWatchlist(slug);
  const backdropSrc = backdropFailed
    ? getPosterUrl(current.poster)
    : getPosterUrl(current.backdrop || current.poster);
  const posterSrc = posterFailed ? DEFAULT_POSTER_FALLBACK : getPosterUrl(current.poster);

  const handleWatchlist = () => {
    toggleWatchlist({
      slug,
      title: current.title,
      poster: current.poster,
      rating: current.rating,
      year: current.year,
      genres: current.genres || [],
      status: isMovie ? 'Full Movie' : current.isComplete ? 'Completed' : 'Ongoing',
      addedAt: Date.now(),
    });
  };

  return (
    <div className="relative w-full h-[70vh] min-h-[500px] max-h-[750px] overflow-hidden select-none bg-slate-950">
      {/* Background Backdrop Image */}
      <div className="absolute inset-0">
        <img
          src={backdropSrc}
          alt={current.title}
          onError={() => {
            if (!backdropFailed && current.backdrop) {
              setBackdropFailed(true);
            }
          }}
          className="w-full h-full object-cover object-center filter blur-xl scale-110 opacity-35 transform duration-1000 ease-out"
        />
        {/* Right side crisp poster visual on larger screens */}
        <div className="hidden lg:block absolute right-16 top-1/2 -translate-y-1/2 z-10 w-[280px] aspect-[2/3] rounded-2xl overflow-hidden shadow-2xl shadow-black/80 border border-white/10 transform rotate-1 hover:rotate-0 transition-transform duration-500">
          <img
            src={posterSrc}
            alt={current.title}
            onError={() => setPosterFailed(true)}
            className="w-full h-full object-cover"
          />
        </div>
      </div>

      {/* Cinematic Gradient Overlays */}
      <div className="absolute inset-0 bg-gradient-to-t from-[#090a0f] via-[#090a0f]/80 to-transparent z-10" />
      <div className="absolute inset-0 bg-gradient-to-r from-[#090a0f] via-[#090a0f]/90 to-transparent z-10" />
      <div className="absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-[#090a0f] to-transparent z-10 pointer-events-none" />

      {/* Main Content Area */}
      <div className="relative z-20 h-full max-w-7xl mx-auto px-4 md:px-12 flex flex-col justify-end pt-28 sm:pt-32 md:pt-36 pb-10 md:pb-14">
        <div className="max-w-2xl flex flex-col gap-3.5 animate-in fade-in duration-500">
          {/* Metadata badges */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2.5 py-0.5 rounded-full bg-rose-600/90 text-white font-bold tracking-wide uppercase text-[10px]">
              {isMovie ? 'FILM BIOSKOP' : current.isComplete ? 'TAMAT' : 'ONGOING'}
            </span>
            {current.rating && <RatingBadge rating={current.rating} size="md" hasImdb={Boolean(current.imdbId)} />}
            {current.year && (
              <span className="text-slate-300 font-medium px-2 py-0.5 rounded bg-white/10 backdrop-blur-md">
                {current.year}
              </span>
            )}
            {!isMovie && current.episode && (
              <span className="text-rose-400 font-semibold">
                Episode {current.episode}
              </span>
            )}
          </div>

          {/* Title */}
          <h1 className="text-xl sm:text-3xl md:text-4xl lg:text-5xl font-black text-white tracking-tight leading-tight line-clamp-2 drop-shadow-lg max-h-[120px] overflow-hidden">
            {current.title}
          </h1>

          {/* Genres */}
          {current.genres && current.genres.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {current.genres.slice(0, 4).map((g) => (
                <GenreChip key={g} genre={g} size="sm" />
              ))}
            </div>
          )}

          {/* Description */}
          <p className="text-xs sm:text-sm md:text-base text-slate-300/90 line-clamp-3 leading-relaxed max-w-xl">
            {current.synopsis || (
              current.genres?.length
                ? `Saksikan tayangan ${current.title} (${current.year || '2026'}) dengan genre ${current.genres.join(', ')}. Nikmati streaming Full HD lengkap dengan terjemahan subtitle Bahasa Indonesia.`
                : `Saksikan tayangan ${current.title} (${current.year || '2026'}) beresolusi Full HD lengkap dengan subtitle Bahasa Indonesia.`
            )}
          </p>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <Link
              to={`/series/${slug}`}
              className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-sm md:text-base transition-all duration-200 shadow-xl shadow-rose-950/40 active:scale-95"
            >
              <Play className="w-5 h-5 fill-white" />
              <span>Nonton Sekarang</span>
            </Link>

            <button
              onClick={handleWatchlist}
              className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-slate-800/80 hover:bg-slate-700/80 text-slate-100 font-semibold text-sm md:text-base border border-slate-700/80 backdrop-blur-md transition-all duration-200 active:scale-95 cursor-pointer"
            >
              {isSaved ? (
                <>
                  <BookmarkCheck className="w-5 h-5 text-rose-500 fill-rose-500" />
                  <span>Tersimpan</span>
                </>
              ) : (
                <>
                  <Bookmark className="w-5 h-5" />
                  <span>Tambah Watchlist</span>
                </>
              )}
            </button>

            <Link
              to={`/series/${slug}`}
              aria-label="Detail serial"
              className="p-3 rounded-xl bg-white/10 hover:bg-white/20 text-white backdrop-blur-md transition-all active:scale-95"
            >
              <Info className="w-5 h-5" />
            </Link>
          </div>
        </div>

        {/* Carousel controls & Dots */}
        {featuredItems.length > 1 && (
          <div className="flex items-center justify-between pt-6 border-t border-white/10 mt-6">
            <div className="flex items-center gap-1">
              {featuredItems.map((_, idx) => (
                <button
                  key={idx}
                  onClick={() => setCurrentIndex(idx)}
                  aria-label={`Slide ke ${idx + 1}`}
                  className="py-3 px-1 flex items-center justify-center cursor-pointer"
                >
                  <span
                    className={`h-1.5 rounded-full transition-all duration-300 block ${
                      idx === currentIndex
                        ? 'w-8 bg-rose-600'
                        : 'w-2.5 bg-slate-500 hover:bg-slate-300'
                    }`}
                  />
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() =>
                  setCurrentIndex((prev) => (prev - 1 + featuredItems.length) % featuredItems.length)
                }
                aria-label="Slide sebelumnya"
                className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white backdrop-blur-md cursor-pointer transition-colors"
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
              <button
                onClick={() =>
                  setCurrentIndex((prev) => (prev + 1) % featuredItems.length)
                }
                aria-label="Slide berikutnya"
                className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white backdrop-blur-md cursor-pointer transition-colors"
              >
                <ChevronRight className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
